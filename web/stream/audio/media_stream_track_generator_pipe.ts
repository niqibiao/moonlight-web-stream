import { globalObject } from "../../util"
import { Pipe, PipeInfo } from "../pipeline/index"
import { addPipePassthrough } from "../pipeline/pipes"
import { SampleAudioPlayer, TrackAudioPlayer } from "./index"

const MAX_PENDING_AUDIO_WRITES = 8

export class AudioMediaStreamTrackGeneratorPipe implements SampleAudioPlayer {
    static readonly pipeName = "AudioMediaStreamTrackGeneratorPipe"

    static readonly baseType = "audiotrack"
    static readonly type = "audiosample"

    static async getInfo(): Promise<PipeInfo> {
        return {
            environmentSupported: "MediaStreamTrackGenerator" in globalObject()
        }
    }

    implementationName: string

    private base: TrackAudioPlayer

    private trackGenerator: MediaStreamTrackGenerator
    private writer: WritableStreamDefaultWriter<AudioData>
    private closed = false
    private pendingWrites = 0

    constructor(base: TrackAudioPlayer) {
        this.implementationName = `audio_media_stream_track_generator -> ${base.implementationName}`
        this.base = base

        this.trackGenerator = new MediaStreamTrackGenerator({ kind: "audio" })
        this.writer = this.trackGenerator.writable.getWriter()

        addPipePassthrough(this)
    }

    private isFirstSample = true
    submitSample(sample: AudioData): void {
        if (this.closed) {
            sample.close()
            return
        }
        if (this.isFirstSample) {
            this.isFirstSample = false

            this.base.setTrack(this.trackGenerator)
        }
        if (this.pendingWrites >= MAX_PENDING_AUDIO_WRITES) {
            sample.close()
            return
        }
        this.pendingWrites += 1
        this.writer.write(sample).catch(() => {
            sample.close()
        }).finally(() => {
            this.pendingWrites -= 1
        })
    }

    cleanup(): void {
        this.closed = true
        this.writer.releaseLock()
        this.trackGenerator.stop()

        if ("cleanup" in this.base && typeof this.base.cleanup == "function") {
            this.base.cleanup(...arguments)
        }
    }

    getBase(): Pipe | null {
        return this.base
    }

}
