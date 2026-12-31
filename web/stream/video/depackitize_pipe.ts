import { Logger } from "../log"
import { Pipe, PipeInfo } from "../pipeline/index"
import { addPipePassthrough, DataPipe } from "../pipeline/pipes"
import { allVideoCodecs } from "../video"
import { DataVideoRenderer, VideoRendererSetup } from "./index"

export class DepacketizeVideoPipe implements DataPipe {
    static readonly pipeName = "DepacketizeVideoPipe"

    static readonly baseType = "videodata"
    static readonly type = "data"

    static async getInfo(): Promise<PipeInfo> {
        // no link
        return {
            environmentSupported: true,
            supportedVideoCodecs: allVideoCodecs()
        }
    }

    readonly implementationName: string

    private base: DataVideoRenderer

    private lastTimestampMicroseconds: number | null = null

    constructor(base: DataVideoRenderer, logger?: Logger) {
        this.implementationName = `depacketize_video -> ${base.implementationName}`
        this.base = base

        addPipePassthrough(this)
    }

    submitData(buffer: Uint8Array) {
        if (buffer.byteLength < 5) {
            return
        }

        const frameType = buffer[0]
        const timestamp = ((buffer[1] << 24) | (buffer[2] << 16) | (buffer[3] << 8) | buffer[4]) >>> 0

        // The u32 timestamp wraps (~71 min of microseconds) and resets on
        // host reconnect; a negative delta makes EncodedVideoChunk throw
        // (duration must fit unsigned long long). Clamp to zero in that case.
        const duration = this.lastTimestampMicroseconds == null
            ? 0
            : Math.max(0, timestamp - this.lastTimestampMicroseconds)
        this.base.submitDecodeUnit({
            type: frameType == 0 ? "delta" : "key",
            data: buffer.subarray(5),
            durationMicroseconds: duration,
            timestampMicroseconds: timestamp,
        })
        this.lastTimestampMicroseconds = timestamp
    }

    setup(setup: VideoRendererSetup) {
        if ("setup" in this.base && typeof this.base.setup == "function") {
            return this.base.setup(...arguments)
        }
    }

    getBase(): Pipe | null {
        return this.base
    }
}
