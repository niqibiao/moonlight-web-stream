import { Api } from "../../api"
import { WebSocketChannel, WebSocketClientboundMessage, WebSocketServerboundMessage } from "../../api_bindings"
import { ClientInputEvent, ControlPacket, ControlPacketConfig, controlPacketDeserialize, controlPacketSerialize, InputBatcher, PacketDirection } from "../../uniffi/moonlight_common_bindings"
import { globalObject } from "../../util"
import { Logger } from "../log"
import { buildPipeline, getPipe, OutputPipeStatic, Pipe, Pipeline, pipelineInputType, pipelineToString } from "../pipeline"
import { DataPipe } from "../pipeline/pipes"
import { StatValue } from "../stats"
import { createSupportedVideoFormatsBits, getSelectedVideoCodec } from "../video"
import { generateControlPacketConfig, IControlStream, Transport, TransportAudioType, TransportConnectData, TransportOptions, TransportShutdown, TransportVideoType } from "./index"

const INPUT_BATCH_INTERVAL_MS = 4
const MAX_CONTROL_BUFFERED_BYTES = 64 * 1024

type WsDelayStats = {
    rtt_ms: number
    base_rtt_ms: number
    queue_delay_ms: number
    dropped_video_frames: number
    freeze_count: number
}

export class WebSocketTransport implements Transport {
    readonly implementationName: string = "web_socket"

    private logger?: Logger

    private ws: WebSocket

    controlStream: WebSocketControlStream
    onconnect: ((connectData: TransportConnectData) => void) | null = null
    onclose: ((shutdown: TransportShutdown) => void) | null = null

    private onOpen: Promise<void>
    private wasConnected: boolean = false

    private internalOnConnect: () => void = () => { }
    private onConnected: Promise<void> = new Promise(resolve => this.internalOnConnect = resolve)

    private connectData: TransportConnectData | null = null

    constructor(api: Api, logger?: Logger) {
        this.logger = logger

        const wsApiHost = api.host_url.replace(/^http(s)?:/, "ws$1:")
        this.ws = new WebSocket(`${wsApiHost}/host/stream/web_socket`)

        // Configure Web Socket
        this.ws.binaryType = "arraybuffer"

        // Add Event Listeners
        this.ws.addEventListener("error", this.onError.bind(this))
        this.onOpen = new Promise((resolve, reject) => {
            this.ws.addEventListener("error", reject)
            this.ws.addEventListener("open", () => resolve())
        })
        this.ws.addEventListener("close", this.onClose.bind(this))
        this.ws.addEventListener("message", this.onMessage.bind(this))

        // Create control stream
        const config = generateControlPacketConfig()
        this.controlStream = new WebSocketControlStream(this.ws, config)
    }

    // -- Web Socket Events
    private onError() {
        // TODO: log the error
        this.close()
    }

    private sendMessage(message: WebSocketServerboundMessage) {
        this.ws.send(JSON.stringify(message))
    }
    private onMessage(event: MessageEvent) {
        const data = event.data

        if (typeof data == "string") {
            const message = JSON.parse(data) as WebSocketClientboundMessage

            if ("Response" in message) {
                const response = message.Response
                this.logger?.debug(`received stream response: ${JSON.stringify(response)}`)

                this.wasConnected = true

                this.connectData = {
                    videoType: "data",
                    videoSetup: {
                        codec: getSelectedVideoCodec(response.video_codec) ?? "h264",
                        width: this.options?.width ?? 0,
                        height: this.options?.height ?? 0,
                        fps: this.options?.fps ?? 0
                    },
                    audioType: "data",
                    audioSetup: {
                        channels: response.audio_channel_count,
                        sampleRate: response.audio_sample_rate,
                        streams: response.audio_streams,
                        coupledStreams: response.audio_coupled_streams,
                        samplesPerFrame: response.audio_samples_per_frame,
                        mapping: response.audio_mapping
                    },
                    microphoneType: null,
                    capabilities: { touch: true },
                    appName: response.app_name ?? "Unknown",
                }

                this.internalOnConnect()

                if (this.onconnect) {
                    this.onconnect(this.connectData)
                }
            } else if ("Stats" in message) {
                if ("Pong" in message.Stats) {
                    const pongId = message.Stats.Pong
                    this.onPongReceive(pongId)
                } else if ("RelayRtt" in message.Stats) {
                    const relayRtt = message.Stats.RelayRtt
                    this.relayStats = {
                        rttMs: relayRtt.rtt_ms,
                        rttVarianceMs: relayRtt.rtt_variance_ms
                    }
                } else if ("WebSocketStats" in message.Stats) {
                    this.wsDelayStats = message.Stats.WebSocketStats
                }
            } else if ("HostError" in message) {
                this.logger?.debug(`Host failed with code ${message.HostError.code}${message.HostError.reason ? `: ${message.HostError.reason}` : ""}`, { type: "fatalDescription" })

                this.close()
            }
        } else if (data instanceof ArrayBuffer) {
            const view = new Uint8Array(data)
            const channel = view[0]

            if (channel == WebSocketChannel.CONTROL) {
                this.controlStream.onRawPacket(view.subarray(1))
            } else if (channel == WebSocketChannel.VIDEO) {
                const payload = view.subarray(1)
                if (!this.videoPipeline) {
                    if (payload.length > 0 && payload[0] !== 0) {
                        this.prePipelineVideoFrames = [payload]
                    } else if (this.prePipelineVideoFrames.length > 0 && this.prePipelineVideoFrames.length < 30) {
                        this.prePipelineVideoFrames.push(payload)
                    }
                    return
                }
                this.submitVideoPayload(payload)
            } else if (channel == WebSocketChannel.AUDIO) {
                this.audioPipeline?.submitData(view.subarray(1))
            }
        }
    }

    private submitVideoPayload(payload: Uint8Array<ArrayBuffer>) {
        this.videoPipeline?.submitData(payload)
        if (this.videoPipeline && "pollRequestIdr" in this.videoPipeline && typeof this.videoPipeline.pollRequestIdr == "function" && this.videoPipeline.pollRequestIdr()) {
            this.logger?.debug("requesting idr")

            this.controlStream.sendRaw(new ControlPacket.RequestIdr())
        }
    }

    // -- Connect
    private options: TransportOptions | null = null
    async startStream(options: TransportOptions): Promise<void> {
        this.logger?.debug("Waiting for Web Socket to open")

        await this.onOpen
        this.options = options

        this.logger?.debug(`Web Socket opened, sending stream request: ${JSON.stringify(options)}`)

        this.sendMessage({
            Request: {
                host_id: options.hostId,
                app_id: options.appId,
                width: options.width,
                height: options.height,
                fps: options.fps,
                bitrate: options.bitrate,
                hdr: options.hdr,
                local_audio_play_mode: options.localAudioPlayMode,
                supported_codecs: createSupportedVideoFormatsBits(options.supportedCodecs),
                preferred_codecs: options.preferredCodecs ? createSupportedVideoFormatsBits(options.preferredCodecs) : 0,
            }
        })
    }

    private onClose() {
        this.close()
    }

    private videoPipeline: DataPipe | null = null
    private pendingVideoPipeline: DataPipe | null = null
    private prePipelineVideoFrames: Array<Uint8Array<ArrayBuffer>> = []

    async connectVideoPipeline(pipeline: Pipeline, rendererOptions?: unknown): Promise<Pipe> {
        if (!this.connectData) {
            throw "web socket stream not yet connected!"
        }

        const inputType = pipelineInputType(pipeline)
        if (inputType != "data") {
            this.logger?.debug(`invalid web socket video pipeline ${pipelineToString(pipeline)}`, { type: "fatalDescription" })
            throw "error"
        }

        this.pendingVideoPipeline = await buildPipeline(pipeline, this.logger, rendererOptions) as DataPipe
        if (!this.pendingVideoPipeline) {
            throw "failed to build web socket video pipeline"
        }
        return this.pendingVideoPipeline
    }

    onVideoPipelineReady(): void {
        if (!this.pendingVideoPipeline) {
            return
        }

        this.videoPipeline = this.pendingVideoPipeline
        this.pendingVideoPipeline = null

        const buffered = this.prePipelineVideoFrames.splice(0)
        for (const payload of buffered) {
            this.submitVideoPayload(payload)
        }
    }

    private audioPipeline: DataPipe | null = null

    async connectAudioPipeline(pipeline: Pipeline): Promise<Pipe> {
        if (!this.connectData) {
            throw "web socket stream not yet connected!"
        }

        const inputType = pipelineInputType(pipeline)
        if (inputType != "data") {
            this.logger?.debug(`invalid web socket audio pipeline type ${pipelineToString(pipeline)}`, { type: "fatalDescription" })
            throw "error"
        }

        this.audioPipeline = await buildPipeline(pipeline, this.logger) as DataPipe
        return this.audioPipeline
    }

    async connectMicrophonePipeline(_pipeline: Pipeline): Promise<Pipe | null> {
        // TODO
        return null
    }

    private relayStats: { rttMs: number, rttVarianceMs: number } | null = null
    private wsDelayStats: WsDelayStats | null = null
    async getStats(): Promise<Record<string, StatValue>> {
        const out: Record<string, StatValue> = {}

        if (this.connectData) {
            out.codec = this.connectData.videoSetup.codec
            out.resolution = `Width: ${this.connectData.videoSetup.width}, Height: ${this.connectData.videoSetup.height}, Fps: ${this.connectData.videoSetup.fps}`
        }

        if (this.relayStats) {
            out.hostToRelayRttMs = this.relayStats.rttMs
            out.hostToRelayRttVarianceMs = this.relayStats.rttVarianceMs
        }
        if (this.wsDelayStats) {
            out.wsRttMs = this.wsDelayStats.rtt_ms
            out.wsBaseRttMs = this.wsDelayStats.base_rtt_ms
            out.wsQueueDelayMs = this.wsDelayStats.queue_delay_ms
            out.wsDroppedVideoFrames = this.wsDelayStats.dropped_video_frames
            out.wsFreezeCount = this.wsDelayStats.freeze_count
        }
        out.wsBufferedBytes = this.ws.bufferedAmount
        if (this.ws.readyState == WebSocket.OPEN) {
            out.relayToClientRttMs = await this.doPing()
        }

        return out
    }

    // Do ping pong to get rtt
    private onPongPromise: Promise<number> | null = null
    private pongReceiveResolve: (() => void) | null = null

    private onPongReceive(_id: number) {
        if (this.pongReceiveResolve) {
            this.pongReceiveResolve()
        }
    }
    private async doPing(): Promise<number> {
        // Make sure that the socket is open and we're connected
        await this.onConnected

        // Check if we've already send a ping
        if (this.onPongPromise) {
            return await this.onPongPromise
        }

        // Setup pong receive
        this.onPongPromise = new Promise<number>(resolve => {
            const start = performance.now()

            this.pongReceiveResolve = () => {
                this.pongReceiveResolve = null
                this.onPongPromise = null

                const diff = performance.now() - start
                resolve(diff)
            }
        })

        // Send Ping
        this.sendMessage({
            Stats: {
                Ping: Math.floor(Math.random() * 1000)
            }
        })

        return await this.onPongPromise
    }

    private dispatchedClosed: boolean = false
    async close(): Promise<void> {
        this.controlStream.close()
        if (this.pongReceiveResolve) {
            const resolve = this.pongReceiveResolve
            this.pongReceiveResolve = null
            this.onPongPromise = null
            resolve()
        }
        this.ws.close()
        if (!this.dispatchedClosed && this.onclose) {
            this.dispatchedClosed = true
            if (this.wasConnected) {
                this.onclose("failed")
            } else {
                this.onclose("failednoconnect")
            }
        }
    }

}
class WebSocketControlStream implements IControlStream {
    onreceive: ((packet: ControlPacket) => void) | null = null

    private ws: WebSocket

    private config: ControlPacketConfig

    private batcher: InputBatcher = new InputBatcher()
    private batchSendTimeout: number | null = null
    private lastBatchedSendMs: number = -Infinity

    constructor(ws: WebSocket, config: ControlPacketConfig) {
        this.ws = ws
        this.config = config
    }

    send(input: ClientInputEvent): void {
        const sendNow = this.batcher.batchInput(input)
        if (sendNow.length > 0) {
            // Preserve ordering so clicks/keys land at the latest queued pointer coordinates.
            this.flushBatchedInputs(true)
            for (const packet of sendNow) {
                this.sendRaw(packet)
            }
            return
        }

        if (!this.batcher.isDirty()) {
            return
        }

        const elapsed = performance.now() - this.lastBatchedSendMs
        if (elapsed >= INPUT_BATCH_INTERVAL_MS) {
            // Leading-edge dispatch with no idle timer when input rate is below the cap.
            this.flushBatchedInputs(false)
            return
        }

        if (this.batchSendTimeout == null) {
            const delayMs = Math.max(1, Math.ceil(INPUT_BATCH_INTERVAL_MS - elapsed))
            this.batchSendTimeout = globalObject().setTimeout(this.boundSendBatchedInputs, delayMs)
        }
    }

    private flushBatchedInputs(force: boolean) {
        if (!this.batcher.isDirty()) {
            return
        }
        if (!force && this.ws.readyState == WebSocket.OPEN && this.ws.bufferedAmount > MAX_CONTROL_BUFFERED_BYTES) {
            if (this.batchSendTimeout == null) {
                this.batchSendTimeout = globalObject().setTimeout(this.boundSendBatchedInputs, INPUT_BATCH_INTERVAL_MS)
            }
            return
        }

        if (this.batchSendTimeout != null) {
            globalObject().clearTimeout(this.batchSendTimeout)
            this.batchSendTimeout = null
        }

        this.lastBatchedSendMs = performance.now()
        const packets = this.batcher.removeBatchedInputs()
        for (const packet of packets) {
            this.sendRaw(packet)
        }
    }

    private trySendBufferedPackets() {
        if (this.ws.readyState != WebSocket.OPEN) {
            return
        }

        for (const packet of this.packetBuffer.splice(0)) {
            this.sendRaw(packet)
        }
    }

    private packetBuffer: Array<ControlPacket> = []
    sendRaw(packet: ControlPacket): void {
        if (this.ws.readyState != WebSocket.OPEN) {
            this.packetBuffer.push(packet)
            return
        }
        this.trySendBufferedPackets()

        const packetBuffer = controlPacketSerialize(this.config, packet)
        if (!packetBuffer) {
            console.debug("failed to serialize control packet", packet)
            return
        }
        const packetView = new Uint8Array(packetBuffer)

        const message = new Uint8Array(1 + packetView.length)
        message[0] = WebSocketChannel.CONTROL
        message.set(packetView, 1)

        this.ws.send(message)
    }

    onRawPacket(packetBuffer: Uint8Array) {
        const packet = controlPacketDeserialize(this.config, PacketDirection.ClientBound, packetBuffer.slice().buffer)
        if (this.onreceive && packet) {
            this.onreceive(packet)
        } else if (!packet) {
            console.debug("failed to deserialize packet", packetBuffer)
        }
    }

    private boundSendBatchedInputs = this.sendBatchedInputs.bind(this)
    private sendBatchedInputs() {
        this.batchSendTimeout = null
        if (!this.batcher.isDirty()) {
            return
        }

        this.flushBatchedInputs(false)
    }

    close(): void {
        if (this.batchSendTimeout != null) {
            globalObject().clearTimeout(this.batchSendTimeout)
            this.batchSendTimeout = null
        }
    }
}
