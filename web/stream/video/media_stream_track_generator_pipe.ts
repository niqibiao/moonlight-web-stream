import { globalObject } from "../../util"
import { Pipe, PipeInfo } from "../pipeline/index"
import { addPipePassthrough } from "../pipeline/pipes"
import { StatValue } from "../stats"
import { allVideoCodecs } from "../video"
import { FrameVideoRenderer, TrackVideoRenderer } from "./index"

export class VideoMediaStreamTrackGeneratorPipe implements FrameVideoRenderer {
    static readonly pipeName = "VideoMediaStreamTrackGeneratorPipe"

    static readonly baseType = "videotrack"
    static readonly type = "videoframe"

    static async getInfo(): Promise<PipeInfo> {
        // https://developer.mozilla.org/en-US/docs/Web/API/MediaStreamTrackGenerator
        return {
            environmentSupported: "MediaStreamTrackGenerator" in globalObject(),
            supportedVideoCodecs: allVideoCodecs()
        }
    }

    readonly implementationName: string

    private base: TrackVideoRenderer

    private trackGenerator: MediaStreamTrackGenerator
    private writer: WritableStreamDefaultWriter<VideoFrame>
    private closed = false
    private writing = false
    private pendingFrame: VideoFrame | null = null
    private framesDropped = 0

    constructor(base: TrackVideoRenderer) {
        this.implementationName = `video_media_stream_track_generator -> ${base.implementationName}`
        this.base = base

        this.trackGenerator = new MediaStreamTrackGenerator({ kind: "video" })
        this.writer = this.trackGenerator.writable.getWriter()

        addPipePassthrough(this)
    }

    private isFirstSample = true

    submitFrame(frame: VideoFrame): void {
        if (this.closed) {
            frame.close()
            return
        }

        if (this.isFirstSample) {
            this.isFirstSample = false

            this.base.setTrack(this.trackGenerator)
        }

        // Keep at most one pending frame so stale frames cannot back up hardware decoder buffers.
        if (this.writing) {
            if (this.pendingFrame) {
                this.pendingFrame.close()
                this.framesDropped += 1
            }
            this.pendingFrame = frame
            return
        }

        this.writeFrame(frame)
    }

    private writeFrame(frame: VideoFrame): void {
        this.writing = true
        this.writer.write(frame).catch(() => {
            frame.close()
        }).finally(() => {
            this.writing = false
            if (this.closed) {
                this.pendingFrame?.close()
                this.pendingFrame = null
                return
            }
            const next = this.pendingFrame
            this.pendingFrame = null
            if (next) {
                this.writeFrame(next)
            }
        })
    }

    async reportStats(statsObject: Record<string, StatValue>): Promise<void> {
        statsObject.rendererFramesDropped = this.framesDropped
        if ("reportStats" in this.base && typeof this.base.reportStats == "function") {
            await this.base.reportStats(statsObject)
        }
    }

    cleanup(): void {
        this.closed = true
        this.pendingFrame?.close()
        this.pendingFrame = null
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
