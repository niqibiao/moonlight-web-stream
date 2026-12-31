import assert from "node:assert/strict"
import test from "node:test"
import defaultSettings from "../web/default_settings.ts"
import { videoDecoderCodecInBand } from "../web/stream/video/codec_level.ts"

test("videoDecoderCodecInBand computes 2560x1440@60 codec strings with AV1 High profile 1", () => {
    const cases = [
        ["h264", "avc3.42E033"],
        ["h265", "hev1.1.6.L150.B0"],
        ["h265Main10", "hev1.2.4.L150.90"],
        ["h265Rext8444", "hev1.6.6.L150.90"],
        ["h265Rext10444", "hev1.6.10.L150.90"],
        ["av1Main8", "av01.0.12M.08"],
        ["av1Main10", "av01.0.12M.10"],
        ["av1High8444", "av01.1.12M.08"],
        ["av1High10444", "av01.1.12M.10"],
    ]

    for (const [codec, expected] of cases) {
        assert.equal(videoDecoderCodecInBand(codec, 2560, 1440, 60), expected, codec)
    }
})

test("defaultSettings raises new-session bitrate default to 20000 Kbps", () => {
    assert.equal(defaultSettings.bitrate, 20000)
})
