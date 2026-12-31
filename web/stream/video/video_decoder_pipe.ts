import { VideoFormats } from "../../uniffi/moonlight_common_bindings"
import { globalObject } from "../../util"
import { Logger } from "../log"
import { Pipe, PipeInfo } from "../pipeline/index"
import { addPipePassthrough } from "../pipeline/pipes"
import { StatValue } from "../stats"
import { emptyVideoCodecs, } from "../video"
import { videoDecoderCodecInBand } from "./codec_level"
import { CodecStreamTranslator, H264StreamVideoTranslator, H265StreamVideoTranslator, VIDEO_DECODER_CODECS_OUT_OF_BAND } from "./annex_b_translator"
import { createH264SpsPatchCache, H264SpsPatchCache, patchH264AnnexBKeyFrame } from "./h264_sps"
import { DataVideoRenderer, FrameVideoRenderer, VideoDecodeUnit, VideoRendererSetup } from "./index"

export const VIDEO_DECODER_CODECS_IN_BAND: Record<keyof VideoFormats, string> = {
    // avc1 = out of band config, avc3 = in band with sps, pps, idr
    "h264": "avc3.42E01E",
    "h264High8444": "avc3.640032",
    // hvc1 = out of band config, hev1 = in band with sps, pps, idr
    "h265": "hev1.1.6.L93.B0",
    "h265Main10": "hev1.2.4.L120.90",
    "h265Rext8444": "hev1.6.6.L93.90",
    "h265Rext10444": "hev1.6.10.L120.90",
    // av1 doesn't have in band and out of band distinction
    "av1Main8": "av01.0.04M.08",
    "av1Main10": "av01.0.04M.10",
    "av1High8444": "av01.1.08M.08",
    "av1High10444": "av01.1.08M.10"
}

async function isCodecConfigSupported(codec: string, requireHardware: boolean): Promise<boolean> {
    try {
        const result = await VideoDecoder.isConfigSupported(
            requireHardware
                ? { codec, hardwareAcceleration: "prefer-hardware" }
                : { codec }
        )
        return result.supported ? true : false
    } catch {
        return false
    }
}

async function detectCodecs(): Promise<VideoFormats> {
    if (!("isConfigSupported" in VideoDecoder)) {
        const codecs = emptyVideoCodecs()

        // We're just guessing that this browser supports h264
        codecs.h264 = true
        return codecs
    }

    const codecs = emptyVideoCodecs()
    const promises = []

    for (const codec2 in codecs) {
        const codec = codec2 as keyof VideoFormats
        // Only advertise non-baseline codecs when hardware decoding is available
        // so streams do not silently fall back to CPU software decoding.
        const requireHardware = codec != "h264"

        promises.push((async () => {
            const [supportedInBand, supportedOutOfBand] = await Promise.all([
                isCodecConfigSupported(VIDEO_DECODER_CODECS_IN_BAND[codec], requireHardware),
                isCodecConfigSupported(VIDEO_DECODER_CODECS_OUT_OF_BAND[codec], requireHardware),
            ])

            codecs[codec] = supportedInBand || supportedOutOfBand
        })())
    }
    await Promise.all(promises)

    // TODO: Firefox, Safari, Chrome say they can play this codec, but they can't
    codecs.h264High8444 = false

    return codecs
}
async function getIfConfigSupported(config: VideoDecoderConfig): Promise<VideoDecoderConfig | null> {
    const supported = await VideoDecoder.isConfigSupported(config)
    if (supported.supported) {
        return config
    }
    return null
}

export class VideoDecoderPipe implements DataVideoRenderer {
    static readonly pipeName = "VideoDecoderPipe"

    static readonly baseType = "videoframe"
    static readonly type = "videodata"

    static async getInfo(): Promise<PipeInfo> {
        const supported = "VideoDecoder" in globalObject()

        return {
            environmentSupported: supported,
            supportedVideoCodecs: supported ? await detectCodecs() : emptyVideoCodecs()
        }
    }

    readonly implementationName: string

    private logger: Logger | null

    private base: FrameVideoRenderer

    private width = 0
    private height = 0
    private fps = 0
    private codec: keyof VideoFormats | null = null
    private spsPatchCache: H264SpsPatchCache = createH264SpsPatchCache()
    private loggedSpsPatch = false

    private errored = false
    private config: VideoDecoderConfig | null = null
    private translator: CodecStreamTranslator | null = null
    private decoder: VideoDecoder

    constructor(base: FrameVideoRenderer, logger?: Logger) {
        this.implementationName = `video_decoder -> ${base.implementationName}`
        this.logger = logger ?? null

        this.base = base

        this.decoder = new VideoDecoder({
            error: this.onError.bind(this),
            output: this.onOutput.bind(this)
        })

        addPipePassthrough(this)
    }

    private onError(error: any) {
        this.errored = true

        this.logger?.debug(`VideoDecoder has an error ${"toString" in error ? error.toString() : `${error}`}`, { type: "fatal" })
        console.error(error)
    }

    private onOutput(frame: VideoFrame) {
        const submittedAt = this.submitTimes.get(frame.timestamp)
        if (submittedAt != null) {
            this.submitTimes.delete(frame.timestamp)
            const decodeMs = performance.now() - submittedAt
            this.decodeTimeEwmaMs = this.decodeTimeEwmaMs == null
                ? decodeMs
                : this.decodeTimeEwmaMs * 0.8 + decodeMs * 0.2
        }
        this.framesDecoded += 1
        this.base.submitFrame(frame)
    }

    private async trySetConfig(codec: string) {
        const baseConfig = {
            codedWidth: this.width,
            codedHeight: this.height,
        }

        if (!this.config) {
            this.config = await getIfConfigSupported({
                codec,
                hardwareAcceleration: "prefer-hardware",
                optimizeForLatency: true,
                ...baseConfig
            })
        }

        if (!this.config) {
            this.config = await getIfConfigSupported({
                codec,
                optimizeForLatency: true,
                ...baseConfig
            })
        }

        if (!this.config) {
            this.config = await getIfConfigSupported({
                codec,
                ...baseConfig
            })
        }
    }
    async setup(setup: VideoRendererSetup): Promise<void> {
        this.width = setup.width
        this.height = setup.height
        this.fps = setup.fps
        this.codec = setup.codec

        const codec = videoDecoderCodecInBand(setup.codec, setup.width, setup.height, setup.fps)
            ?? VIDEO_DECODER_CODECS_IN_BAND[setup.codec]
        await this.trySetConfig(codec)

        if (!this.config) {
            if (setup.codec == "h264" || setup.codec == "h264High8444") {
                this.translator = new H264StreamVideoTranslator(this.logger ?? undefined)

                const codec = VIDEO_DECODER_CODECS_OUT_OF_BAND[setup.codec]
                await this.trySetConfig(codec)
            } else if (setup.codec == "h265" || setup.codec == "h265Main10" || setup.codec == "h265Rext8444" || setup.codec == "h265Rext10444") {
                this.translator = new H265StreamVideoTranslator(this.logger ?? undefined)

                const codec = VIDEO_DECODER_CODECS_OUT_OF_BAND[setup.codec]
                await this.trySetConfig(codec)
            } else if (setup.codec == "av1Main8" || setup.codec == "av1Main10" || setup.codec == "av1High8444" || setup.codec == "av1High10444") {
                this.errored = true
                this.logger?.debug("Av1 stream translator is not implemented currently!", { type: "fatalDescription" })
                return
            } else {
                this.errored = true
                this.logger?.debug(`Failed to find stream translator for codec ${setup.codec}`)
                return
            }
        }

        if (!this.config) {
            this.errored = true
            this.logger?.debug(`Failed to setup VideoDecoder for codec ${setup.codec} because of missing config`)
            return
        }
        this.translator?.setBaseConfig(this.config)

        this.logger?.debug(`VideoDecoder config: ${JSON.stringify(this.config)}`)

        this.reset()

        this.decoderSetupFinished = true

        if ("setup" in this.base && typeof this.base.setup == "function") {
            await this.base.setup(...arguments)
        }
        this.flushBufferedUnits()
    }

    private decoderSetupFinished = false
    private lastIdrRequestMs = -Infinity
    private needsKeyFrame = true
    private droppedDeltaWhileWaitingKeyFrame = 0
    private framesDecoded = 0
    private framesDropped = 0
    private decodeTimeEwmaMs: number | null = null
    private submitTimes = new Map<number, number>()

    private bufferedUnits: Array<VideoDecodeUnit> = []
    private flushBufferedUnits() {
        if (this.bufferedUnits.length > 0) {
            const bufferedUnits = this.bufferedUnits.splice(0)
            for (const bufferedUnit of bufferedUnits) {
                this.submitDecodeUnit(bufferedUnit)
            }
        }
    }

    private recordSubmitTime(timestampMicroseconds: number) {
        if (this.submitTimes.size >= 120) {
            const oldestKey = this.submitTimes.keys().next().value
            if (oldestKey !== undefined) {
                this.submitTimes.delete(oldestKey)
            }
        }
        this.submitTimes.set(timestampMicroseconds, performance.now())
    }

    submitDecodeUnit(unit: VideoDecodeUnit): void {
        if (this.errored) {
            console.debug("Cannot submit video decode unit because the stream errored")
            return
        }
        if (!this.decoderSetupFinished) {
            this.bufferedUnits.push(unit)
            return
        }

        this.flushBufferedUnits()

        if (unit.type == "key" && this.decoder.decodeQueueSize > 2) {
            this.reset()
        }

        if (this.translator) {
            const value = this.translator.submitDecodeUnit(unit)
            if (value.error) {
                this.errored = true
                this.logger?.debug("VideoDecoder has errored!")
                return
            }

            const { configure, chunk } = value

            if (!chunk) {
                console.debug("No chunk received!")
                this.droppedDeltaWhileWaitingKeyFrame += 1
                this.framesDropped += 1
                return
            }

            if (configure) {
                console.debug("Resetting video decoder config with", configure)

                this.submitTimes.clear()
                this.decoder.reset()
                this.decoder.configure(configure)
            }

            if (unit.type == "key") {
                this.droppedDeltaWhileWaitingKeyFrame = 0
            }

            this.recordSubmitTime(unit.timestampMicroseconds)
            const encodedChunk = new EncodedVideoChunk({
                type: unit.type,
                timestamp: unit.timestampMicroseconds,
                duration: unit.durationMicroseconds,
                data: chunk,
            })
            this.decoder.decode(encodedChunk)
        } else {
            if (unit.type != "key" && this.needsKeyFrame) {
                this.droppedDeltaWhileWaitingKeyFrame += 1
                this.framesDropped += 1
                return
            }
            this.needsKeyFrame = false
            this.droppedDeltaWhileWaitingKeyFrame = 0

            let chunkData = unit.data
            if (unit.type == "key" && (this.codec == "h264" || this.codec == "h264High8444")) {
                const rewritten = patchH264AnnexBKeyFrame(unit.data, this.spsPatchCache)
                chunkData = rewritten.data
                if (rewritten.patched && !this.loggedSpsPatch) {
                    this.loggedSpsPatch = true
                    this.logger?.debug("Patched H.264 SPS VUI for zero-reorder low-latency decoding")
                }
            }

            this.recordSubmitTime(unit.timestampMicroseconds)
            const chunk = new EncodedVideoChunk({
                type: unit.type,
                data: chunkData,
                timestamp: unit.timestampMicroseconds,
                duration: unit.durationMicroseconds
            })

            this.decoder.decode(chunk)
        }
    }

    private reset() {
        this.framesDropped += this.decoder.decodeQueueSize
        this.submitTimes.clear()
        if (!this.translator) {
            this.decoder.reset()
            this.needsKeyFrame = true

            if (this.config) {
                this.decoder.configure(this.config)
            } else {
                this.logger?.debug("Failed to configure VideoDecoder because of missing config", { type: "fatal" })
            }
        } else if (this.config) {
            this.translator.setBaseConfig(this.config)
        }
    }

    pollRequestIdr(): boolean {
        const IDR_REQUEST_COOLDOWN_MS = 500
        const now = performance.now()
        const canRequest = now - this.lastIdrRequestMs >= IDR_REQUEST_COOLDOWN_MS
        let requestIdr = false

        const estimatedQueueDelayMs = this.fps > 0 ? this.decoder.decodeQueueSize * 1000 / this.fps : 0
        if (estimatedQueueDelayMs > 200 && this.decoder.decodeQueueSize > 2 && canRequest) {
            // We have more than 200ms backlog in the decoder -> flush and request an IDR.
            requestIdr = true
            this.reset()
            console.debug(`Requesting idr because of decode queue size(${this.decoder.decodeQueueSize}) and estimated delay of the queue: ${estimatedQueueDelayMs}`)
        } else if (this.needsKeyFrame && this.droppedDeltaWhileWaitingKeyFrame > 0 && canRequest) {
            requestIdr = true
            console.debug(`Requesting idr because ${this.droppedDeltaWhileWaitingKeyFrame} delta frames arrived while waiting for keyframe`)
        }

        if ("pollRequestIdr" in this.base && typeof this.base.pollRequestIdr == "function") {
            if (this.base.pollRequestIdr(...arguments)) {
                requestIdr = true
            }
        }

        if (requestIdr) {
            this.lastIdrRequestMs = now
        }

        return requestIdr
    }

    async reportStats(statsObject: Record<string, StatValue>): Promise<void> {
        statsObject.decodeQueueSize = this.decoder.decodeQueueSize
        statsObject.framesDecoded = this.framesDecoded
        statsObject.framesDropped = this.framesDropped
        if (this.decodeTimeEwmaMs != null) {
            statsObject.decodeTimeMs = this.decodeTimeEwmaMs
        }
        if ("reportStats" in this.base && typeof this.base.reportStats == "function") {
            await this.base.reportStats(statsObject)
        }
    }

    cleanup() {
        this.decoder.close()

        if ("cleanup" in this.base && typeof this.base.cleanup == "function") {
            return this.base.cleanup(arguments)
        }
    }

    getBase(): Pipe | null {
        return this.base
    }
}
