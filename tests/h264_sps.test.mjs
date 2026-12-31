import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import test from "node:test"
import {
    createH264SpsPatchCache,
    patchH264AnnexBKeyFrame,
    patchH264SpsLowLatency,
} from "../web/stream/video/h264_sps.ts"

function splitAnnexB(buf) {
    const entries = []
    let i = 0
    while (i < buf.length) {
        let scLen = 0
        if (i + 3 < buf.length && buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 0 && buf[i + 3] === 1) {
            scLen = 4
        } else if (i + 2 < buf.length && buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 1) {
            scLen = 3
        }
        if (scLen > 0) {
            const start = i + scLen
            let j = start
            while (j < buf.length) {
                if (
                    (j + 3 < buf.length && buf[j] === 0 && buf[j + 1] === 0 && buf[j + 2] === 0 && buf[j + 3] === 1) ||
                    (j + 2 < buf.length && buf[j] === 0 && buf[j + 1] === 0 && buf[j + 2] === 1)
                ) {
                    break
                }
                j += 1
            }
            entries.push({ startCode: buf.subarray(i, start), nalu: buf.subarray(start, j) })
            i = j
        } else {
            i += 1
        }
    }
    return entries
}

function concatBytes(chunks) {
    const total = chunks.reduce((sum, c) => sum + c.length, 0)
    const out = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
        out.set(chunk, offset)
        offset += chunk.length
    }
    return out
}

function generateH264(args) {
    return new Uint8Array(
        execFileSync(
            "ffmpeg",
            ["-hide_banner", "-loglevel", "error", ...args, "-f", "h264", "pipe:1"],
            { maxBuffer: 64 * 1024 * 1024 },
        ),
    )
}

function traceSps(annexB) {
    const res = spawnSync(
        "ffmpeg",
        ["-hide_banner", "-i", "pipe:0", "-c", "copy", "-bsf:v", "trace_headers", "-f", "null", "-"],
        { input: annexB, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
    )
    assert.equal(res.status, 0, `ffmpeg trace_headers failed: ${res.stderr}`)
    const lines = res.stderr.split("\n")
    const start = lines.findIndex((line) => line.includes("Sequence Parameter Set"))
    assert.ok(start >= 0, `no SPS found in trace_headers output:\n${res.stderr}`)
    const spsLines = []
    for (let i = start + 1; i < lines.length; i += 1) {
        const line = lines[i]
        if (!line.includes("[trace_headers")) {
            continue
        }
        if (
            line.includes("Picture Parameter Set") ||
            line.includes("Supplemental Enhancement") ||
            line.includes("Slice Header") ||
            line.includes("Access Unit Delimiter") ||
            line.includes("Sequence Parameter Set")
        ) {
            break
        }
        spsLines.push(line)
    }
    return spsLines.join("\n")
}

function extractTraceField(trace, name) {
    const match = trace.match(new RegExp(`\\b${name}\\b\\s+[01]+\\s*=\\s*(-?\\d+)`))
    return match ? Number(match[1]) : null
}

function stripBsrFromSps(spsNalu) {
    // Strip emulation prevention bytes
    const rbsp = [spsNalu[0]]
    let zeros = 0
    for (let i = 1; i < spsNalu.length; i += 1) {
        const b = spsNalu[i]
        if (zeros === 2 && b === 0x03) {
            zeros = 0
            continue
        }
        rbsp.push(b)
        zeros = b === 0 ? zeros + 1 : 0
    }
    const buf = new Uint8Array(rbsp)
    let bitPos = 0
    const r1 = () => {
        const bit = (buf[bitPos >> 3] >> (7 - (bitPos & 7))) & 1
        bitPos += 1
        return bit
    }
    const rn = (n) => {
        let v = 0
        for (let i = 0; i < n; i += 1) v = (v << 1) | r1()
        return v >>> 0
    }
    const rue = () => {
        let z = 0
        while (r1() === 0) z += 1
        return z === 0 ? 0 : (Math.pow(2, z) - 1) + rn(z)
    }
    const rse = () => {
        const ue = rue()
        return (ue & 1) === 1 ? (ue + 1) / 2 : -(ue / 2)
    }
    const skipHrd = () => {
        const cpb = rue()
        rn(8)
        for (let i = 0; i <= cpb; i += 1) {
            rue()
            rue()
            r1()
        }
        rn(20)
    }

    rn(8)
    const profileIdc = rn(8)
    rn(16)
    rue()
    if ([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135].includes(profileIdc)) {
        const chroma = rue()
        if (chroma === 3) r1()
        rue()
        rue()
        r1()
        if (r1() === 1) {
            const cnt = chroma !== 3 ? 8 : 12
            for (let i = 0; i < cnt; i += 1) {
                if (r1() === 1) {
                    const size = i < 6 ? 16 : 64
                    let last = 8
                    let next = 8
                    for (let j = 0; j < size; j += 1) {
                        if (next !== 0) next = (last + rse() + 256) % 256
                        last = next === 0 ? last : next
                    }
                }
            }
        }
    }
    rue()
    const poc = rue()
    if (poc === 0) rue()
    else if (poc === 1) {
        r1()
        rse()
        rse()
        const n = rue()
        for (let i = 0; i < n; i += 1) rse()
    }
    rue()
    r1()
    rue()
    rue()
    if (r1() === 0) r1()
    r1()
    if (r1() === 1) {
        rue()
        rue()
        rue()
        rue()
    }
    assert.equal(r1(), 1, "expected VUI present before stripping bitstream_restriction_flag")
    if (r1() === 1 && rn(8) === 255) rn(32)
    if (r1() === 1) r1()
    if (r1() === 1) {
        rn(4)
        if (r1() === 1) rn(24)
    }
    if (r1() === 1) {
        rue()
        rue()
    }
    if (r1() === 1) {
        rn(32)
        rn(32)
        r1()
    }
    const nalHrd = r1()
    if (nalHrd === 1) skipHrd()
    const vclHrd = r1()
    if (vclHrd === 1) skipHrd()
    if (nalHrd === 1 || vclHrd === 1) r1()
    r1()
    const bsrPos = bitPos
    const bits = []
    for (let p = 0; p < bsrPos; p += 1) {
        bits.push((buf[p >> 3] >> (7 - (p & 7))) & 1)
    }
    bits.push(0, 1) // bitstream_restriction_flag=0, rbsp_stop_one_bit=1
    while (bits.length % 8 !== 0) bits.push(0)
    const outRbsp = new Uint8Array(bits.length / 8)
    for (let i = 0; i < bits.length; i += 1) {
        if (bits[i]) outRbsp[i >> 3] |= 1 << (7 - (i & 7))
    }
    const out = [outRbsp[0]]
    let z = 0
    for (let i = 1; i < outRbsp.length; i += 1) {
        const b = outRbsp[i]
        if (z === 2 && b <= 3) {
            out.push(0x03)
            z = 0
        }
        out.push(b)
        z = b === 0 ? z + 1 : 0
    }
    return new Uint8Array(out)
}

function replaceSpsInStream(stream, transformSps) {
    const entries = splitAnnexB(stream)
    return concatBytes(
        entries.flatMap(({ startCode, nalu }) => [
            startCode,
            (nalu[0] & 0x1f) === 7 ? transformSps(nalu) : nalu,
        ]),
    )
}

function assertHasZeroReorder(annexB, label) {
    const trace = traceSps(annexB)
    assert.equal(
        extractTraceField(trace, "vui_parameters_present_flag"),
        1,
        `${label}: expected vui_parameters_present_flag=1\n${trace}`,
    )
    assert.equal(
        extractTraceField(trace, "bitstream_restriction_flag"),
        1,
        `${label}: expected bitstream_restriction_flag=1\n${trace}`,
    )
    assert.equal(
        extractTraceField(trace, "max_num_reorder_frames"),
        0,
        `${label}: expected max_num_reorder_frames=0\n${trace}`,
    )
}

test("patches real ffmpeg SPS variants and keeps valid trace_headers output", () => {
    const cases = [
        {
            name: "1280x720 videotoolbox high (no VUI)",
            stream: generateH264([
                "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=60",
                "-frames:v", "2",
                "-c:v", "h264_videotoolbox", "-profile:v", "high", "-bf", "0",
            ]),
            stripBsr: false,
            expectChanged: true,
        },
        {
            name: "1920x1080 libx264 high cropped with Rec.709 VUI and stripped BSR",
            stream: generateH264([
                "-f", "lavfi", "-i", "testsrc2=s=1920x1080:r=60",
                "-frames:v", "2",
                "-c:v", "libx264", "-profile:v", "high", "-preset", "ultrafast",
                "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", "-color_range", "tv",
                "-x264-params", "bframes=0:ref=4:annexb=1:aud=0:repeat-headers=1",
            ]),
            stripBsr: true,
            expectChanged: true,
        },
        {
            name: "2560x1440 libx264 high ref=4 with EPB and stripped BSR",
            stream: generateH264([
                "-f", "lavfi", "-i", "testsrc2=s=2560x1440:r=60",
                "-frames:v", "2",
                "-c:v", "libx264", "-profile:v", "high", "-preset", "veryfast",
                "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", "-color_range", "tv",
                "-x264-params", "bframes=0:ref=4:annexb=1:aud=0:repeat-headers=1",
            ]),
            stripBsr: true,
            expectChanged: true,
            requireEpb: true,
        },
        {
            name: "3840x2160 libx264 high cropped with stripped BSR",
            stream: generateH264([
                "-f", "lavfi", "-i", "testsrc2=s=3840x2160:r=30",
                "-frames:v", "2",
                "-c:v", "libx264", "-profile:v", "high", "-preset", "ultrafast",
                "-x264-params", "bframes=0:ref=4:annexb=1:aud=0:repeat-headers=1",
            ]),
            stripBsr: true,
            expectChanged: true,
        },
        {
            name: "1280x720 libx264 baseline with stripped BSR",
            stream: generateH264([
                "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=30",
                "-frames:v", "2",
                "-c:v", "libx264", "-profile:v", "baseline", "-preset", "ultrafast",
                "-x264-params", "ref=2:annexb=1:aud=0:repeat-headers=1",
            ]),
            stripBsr: true,
            expectChanged: true,
        },
        {
            name: "1280x720 libx264 main with stripped BSR",
            stream: generateH264([
                "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=30",
                "-frames:v", "2",
                "-c:v", "libx264", "-profile:v", "main", "-preset", "ultrafast",
                "-x264-params", "bframes=0:ref=3:annexb=1:aud=0:repeat-headers=1",
            ]),
            stripBsr: true,
            expectChanged: true,
        },
        {
            name: "1280x720 libx264 high custom scaling matrix (cqm=jvt) with stripped BSR",
            stream: generateH264([
                "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=30",
                "-frames:v", "2",
                "-c:v", "libx264", "-profile:v", "high", "-preset", "ultrafast",
                "-x264-params", "bframes=0:ref=2:cqm=jvt:annexb=1:aud=0:repeat-headers=1",
            ]),
            stripBsr: true,
            expectChanged: true,
        },
        {
            name: "1280x720 libx264 high CBR nal_hrd with stripped BSR",
            stream: generateH264([
                "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=30",
                "-frames:v", "2",
                "-c:v", "libx264", "-profile:v", "high", "-preset", "ultrafast",
                "-b:v", "5000k", "-minrate", "5000k", "-maxrate", "5000k", "-bufsize", "5000k",
                "-x264-params", "bframes=0:ref=2:nal-hrd=cbr:annexb=1:aud=0:repeat-headers=1",
            ]),
            stripBsr: true,
            expectChanged: true,
        },
        {
            name: "1280x720 libx264 high with max_num_reorder_frames=2",
            stream: generateH264([
                "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=30",
                "-frames:v", "4",
                "-c:v", "libx264", "-profile:v", "high", "-preset", "ultrafast",
                "-bf", "2",
                "-x264-params", "bframes=2:b-pyramid=normal:ref=3:annexb=1:aud=0:repeat-headers=1",
            ]),
            stripBsr: false,
            expectChanged: true,
            expectOriginalReorder: 2,
        },
    ]

    for (const tc of cases) {
        const input = tc.stripBsr ? replaceSpsInStream(tc.stream, stripBsrFromSps) : tc.stream
        if (tc.requireEpb) {
            const sps = splitAnnexB(input).find(({ nalu }) => (nalu[0] & 0x1f) === 7)?.nalu
            assert.ok(sps, `${tc.name}: missing SPS`)
            let hasEpb = false
            for (let i = 2; i < sps.length; i += 1) {
                if (sps[i - 2] === 0 && sps[i - 1] === 0 && sps[i] === 3) {
                    hasEpb = true
                    break
                }
            }
            assert.equal(hasEpb, true, `${tc.name}: expected EPB bytes inside SPS`)
        }
        if (tc.expectOriginalReorder != null) {
            const origTrace = traceSps(input)
            assert.equal(
                extractTraceField(origTrace, "max_num_reorder_frames"),
                tc.expectOriginalReorder,
                `${tc.name}: unexpected original reorder count\n${origTrace}`,
            )
        }

        const first = patchH264AnnexBKeyFrame(input)
        assert.equal(first.patched, tc.expectChanged, `${tc.name}: unexpected patched flag`)
        assertHasZeroReorder(first.data, tc.name)

        // Idempotent: patching an already-patched keyframe returns the exact input reference
        const second = patchH264AnnexBKeyFrame(first.data)
        assert.equal(second.patched, false, `${tc.name}: second patch must be a no-op`)
        assert.equal(second.data, first.data, `${tc.name}: second patch must return exact reference`)
    }
})

test("returns malformed, truncated, and non-SPS buffers untouched", () => {
    const samples = [
        new Uint8Array([]),
        new Uint8Array([0x67, 0x64]),
        new Uint8Array([0x68, 0xee, 0x3c, 0x80]), // PPS
        new Uint8Array([0x67, 0x64, 0x00, 0x33, 0xff]), // truncated High SPS
        new Uint8Array([0x67, 0x64, 0x00, 0x33, 0x00, 0x00, 0x00, 0x00, 0x00]), // invalid UE
    ]
    for (const sample of samples) {
        assert.equal(patchH264SpsLowLatency(sample), sample)
    }
})

test("preserves mixed 3-byte/4-byte start codes and hits single-entry SPS cache", () => {
    const stream = generateH264([
        "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=60",
        "-frames:v", "2",
        "-c:v", "h264_videotoolbox", "-profile:v", "high", "-bf", "0",
    ])
    const entries = splitAnnexB(stream)
    const sps = entries.find(({ nalu }) => (nalu[0] & 0x1f) === 7)?.nalu
    const pps = entries.find(({ nalu }) => (nalu[0] & 0x1f) === 8)?.nalu
    const idr = entries.find(({ nalu }) => (nalu[0] & 0x1f) === 5)?.nalu
    assert.ok(sps && pps && idr)

    const mixedKeyFrame = concatBytes([
        new Uint8Array([0x00, 0x00, 0x00, 0x01]), sps,
        new Uint8Array([0x00, 0x00, 0x01]), pps,
        new Uint8Array([0x00, 0x00, 0x01]), idr,
    ])
    const cache = createH264SpsPatchCache()
    const res1 = patchH264AnnexBKeyFrame(mixedKeyFrame, cache)
    assert.equal(res1.patched, true)
    assert.ok(cache.raw && cache.patched)
    assert.equal(cache.unchanged, false)

    const res1Entries = splitAnnexB(res1.data)
    assert.deepEqual(Array.from(res1Entries[0].startCode), [0, 0, 0, 1])
    assert.deepEqual(Array.from(res1Entries[1].startCode), [0, 0, 1])
    assert.deepEqual(Array.from(res1Entries[2].startCode), [0, 0, 1])
    assert.deepEqual(res1Entries[1].nalu, pps)
    assert.deepEqual(res1Entries[2].nalu, idr)
    assertHasZeroReorder(res1.data, "mixed start codes")

    // Second call hits cache and produces identical rewritten bytes
    const res2 = patchH264AnnexBKeyFrame(mixedKeyFrame, cache)
    assert.equal(res2.patched, true)
    assert.deepEqual(res2.data, res1.data)

    // Already-patched SPS populates cache.unchanged=true and returns input reference
    const cleanCache = createH264SpsPatchCache()
    const res3 = patchH264AnnexBKeyFrame(res1.data, cleanCache)
    assert.equal(res3.patched, false)
    assert.equal(res3.data, res1.data)
    assert.equal(cleanCache.unchanged, true)
    const res4 = patchH264AnnexBKeyFrame(res1.data, cleanCache)
    assert.equal(res4.patched, false)
    assert.equal(res4.data, res1.data)
})
