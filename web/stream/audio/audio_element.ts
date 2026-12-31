import { globalObject } from "../../util"
import { Pipe, PipeInfo } from "../pipeline/index"
import { addPipePassthrough } from "../pipeline/pipes"
import { AudioPlayerSetup, TrackAudioPlayer } from "./index"

export class AudioElementPlayer implements TrackAudioPlayer {
    static readonly pipeName = "AudioElementPlayer"

    static readonly type = "audiotrack"

    static async getInfo(): Promise<PipeInfo> {
        return {
            environmentSupported: "HTMLAudioElement" in globalObject() && "srcObject" in HTMLAudioElement.prototype,
        }
    }

    readonly implementationName: string = "audio_element"

    private audioElement = document.createElement("audio")
    private oldTrack: MediaStreamTrack | null = null
    private stream: MediaStream | null = null
    private hasUserInteracted = false

    constructor() {
        this.implementationName = "audio_element"

        this.audioElement.classList.add("audio-stream")
        this.audioElement.preload = "none"
        this.audioElement.controls = false
        this.audioElement.autoplay = true
        this.audioElement.muted = true

        addPipePassthrough(this)
    }

    private tryPlay(): void {
        if (!this.stream || !this.oldTrack) {
            return
        }
        if (this.audioElement.paused || this.audioElement.readyState === 0) {
            void this.audioElement.play().catch(() => { })
        }
    }

    setup(_setup: AudioPlayerSetup) {
        return true
    }
    cleanup(): void {
        if (this.oldTrack) {
            this.stream?.removeTrack(this.oldTrack)
            this.oldTrack = null
        }
        this.stream = null
        this.audioElement.srcObject = null
    }

    setTrack(track: MediaStreamTrack): void {
        if (this.oldTrack) {
            this.stream?.removeTrack(this.oldTrack)
            this.oldTrack = null
        }

        // Assign srcObject only once a live track exists; Chromium leaves an
        // element bound to an initially empty MediaStream stuck at readyState 0.
        this.oldTrack = track
        this.stream = new MediaStream([track])
        this.audioElement.srcObject = this.stream
        this.audioElement.muted = !this.hasUserInteracted
        this.tryPlay()
    }

    onUserInteraction(): void {
        this.hasUserInteracted = true
        this.audioElement.muted = false
        this.tryPlay()
    }

    mount(parent: HTMLElement): void {
        parent.appendChild(this.audioElement)
        this.tryPlay()
    }
    unmount(parent: HTMLElement): void {
        parent.removeChild(this.audioElement)
    }

    getBase(): Pipe | null {
        return null
    }
}
