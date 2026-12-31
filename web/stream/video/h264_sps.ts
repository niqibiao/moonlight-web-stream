// Rewrites H.264 SPS VUI parameters so hardware decoders (VideoToolbox,
// D3D11/MediaFoundation) output zero-reorder IPPP frames immediately instead
// of holding 4-6 frames inside the DPB reorder queue.
// Zero imports so Node tests can import this module directly.

const HIGH_PROFILE_IDCS = new Set([
    100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135,
])

function removeEmulationPrevention(nalu: Uint8Array): Uint8Array {
    const out: Array<number> = [nalu[0]]
    let zeros = 0
    for (let i = 1; i < nalu.length; i++) {
        const byte = nalu[i]
        if (zeros === 2 && byte === 0x03) {
            zeros = 0
            continue
        }
        out.push(byte)
        zeros = byte === 0 ? zeros + 1 : 0
    }
    return new Uint8Array(out)
}

function addEmulationPrevention(rbsp: Uint8Array): Uint8Array {
    const out: Array<number> = [rbsp[0]]
    let zeros = 0
    for (let i = 1; i < rbsp.length; i++) {
        const byte = rbsp[i]
        if (zeros === 2 && byte <= 0x03) {
            out.push(0x03)
            zeros = 0
        }
        out.push(byte)
        zeros = byte === 0 ? zeros + 1 : 0
    }
    return new Uint8Array(out)
}

class BitReader {
    private readonly buf: Uint8Array
    bitPos = 0

    constructor(buf: Uint8Array) {
        this.buf = buf
    }

    readBit(): number {
        const byteIndex = this.bitPos >> 3
        if (byteIndex >= this.buf.length) {
            throw new Error("unexpected end of SPS bitstream")
        }
        const bit = (this.buf[byteIndex] >> (7 - (this.bitPos & 7))) & 1
        this.bitPos += 1
        return bit
    }

    readBits(count: number): number {
        let value = 0
        for (let i = 0; i < count; i++) {
            value = (value << 1) | this.readBit()
        }
        return value >>> 0
    }

    readUE(): number {
        let leadingZeros = 0
        while (this.readBit() === 0) {
            leadingZeros += 1
            if (leadingZeros >= 31) {
                throw new Error("invalid exp-golomb code in SPS")
            }
        }
        if (leadingZeros === 0) {
            return 0
        }
        return (Math.pow(2, leadingZeros) - 1) + this.readBits(leadingZeros)
    }

    readSE(): number {
        const ue = this.readUE()
        return (ue & 1) === 1 ? (ue + 1) / 2 : -(ue / 2)
    }
}

class BitWriter {
    private readonly bits: Array<number> = []

    writeBit(bit: number): void {
        this.bits.push(bit & 1)
    }

    writeBits(value: number, count: number): void {
        for (let i = count - 1; i >= 0; i--) {
            this.writeBit((value >>> i) & 1)
        }
    }

    writeUE(value: number): void {
        const v = value + 1
        let bitLen = 0
        let temp = v
        while (temp > 0) {
            bitLen += 1
            temp = Math.floor(temp / 2)
        }
        for (let i = 0; i < bitLen - 1; i++) {
            this.writeBit(0)
        }
        this.writeBits(v, bitLen)
    }

    copyBitsFrom(buf: Uint8Array, startBit: number, endBit: number): void {
        for (let pos = startBit; pos < endBit; pos++) {
            this.writeBit((buf[pos >> 3] >> (7 - (pos & 7))) & 1)
        }
    }

    toRbspBuffer(): Uint8Array {
        // rbsp_trailing_bits(): stop bit 1 followed by zero alignment bits
        this.writeBit(1)
        while (this.bits.length % 8 !== 0) {
            this.writeBit(0)
        }
        const out = new Uint8Array(this.bits.length / 8)
        for (let i = 0; i < this.bits.length; i++) {
            if (this.bits[i] !== 0) {
                out[i >> 3] |= 1 << (7 - (i & 7))
            }
        }
        return out
    }
}

function skipScalingList(br: BitReader, size: number): void {
    let lastScale = 8
    let nextScale = 8
    for (let j = 0; j < size; j++) {
        if (nextScale !== 0) {
            const deltaScale = br.readSE()
            nextScale = ((lastScale + deltaScale) % 256 + 256) % 256
        }
        lastScale = nextScale === 0 ? lastScale : nextScale
    }
}

function skipHrdParameters(br: BitReader): void {
    const cpbCntMinus1 = br.readUE()
    if (cpbCntMinus1 > 31) {
        throw new Error("invalid cpb_cnt_minus1 in SPS")
    }
    br.readBits(4) // bit_rate_scale
    br.readBits(4) // cpb_size_scale
    for (let i = 0; i <= cpbCntMinus1; i++) {
        br.readUE() // bit_rate_value_minus1
        br.readUE() // cpb_size_value_minus1
        br.readBit() // cbr_flag
    }
    br.readBits(5) // initial_cpb_removal_delay_length_minus1
    br.readBits(5) // cpb_removal_delay_length_minus1
    br.readBits(5) // dpb_output_delay_length_minus1
    br.readBits(5) // time_offset_length
}

function writeZeroReorderRestriction(bw: BitWriter, targetDpb: number): void {
    bw.writeBit(1) // bitstream_restriction_flag = 1
    bw.writeBit(1) // motion_vectors_over_pic_boundaries_flag = 1
    bw.writeUE(0) // max_bytes_per_pic_denom
    bw.writeUE(0) // max_bits_per_mb_denom
    bw.writeUE(16) // log2_max_mv_length_horizontal
    bw.writeUE(16) // log2_max_mv_length_vertical
    bw.writeUE(0) // max_num_reorder_frames = 0
    bw.writeUE(targetDpb) // max_dec_frame_buffering
}

/// Returns the original `nalu` reference if no rewrite is needed or parsing fails.
export function patchH264SpsLowLatency(nalu: Uint8Array): Uint8Array {
    if (nalu.length < 4 || (nalu[0] & 0x1f) !== 7) {
        return nalu
    }

    try {
        const rbsp = removeEmulationPrevention(nalu)
        const br = new BitReader(rbsp)

        br.readBits(8) // NAL header
        const profileIdc = br.readBits(8)
        br.readBits(8) // constraint_set flags + reserved
        br.readBits(8) // level_idc
        br.readUE() // seq_parameter_set_id

        if (HIGH_PROFILE_IDCS.has(profileIdc)) {
            const chromaFormatIdc = br.readUE()
            if (chromaFormatIdc === 3) {
                br.readBit() // separate_colour_plane_flag
            }
            br.readUE() // bit_depth_luma_minus8
            br.readUE() // bit_depth_chroma_minus8
            br.readBit() // qpprime_y_zero_transform_bypass_flag
            if (br.readBit() === 1) {
                const scalingListCount = chromaFormatIdc !== 3 ? 8 : 12
                for (let i = 0; i < scalingListCount; i++) {
                    if (br.readBit() === 1) {
                        skipScalingList(br, i < 6 ? 16 : 64)
                    }
                }
            }
        }

        br.readUE() // log2_max_frame_num_minus4
        const picOrderCntType = br.readUE()
        if (picOrderCntType === 0) {
            br.readUE() // log2_max_pic_order_cnt_lsb_minus4
        } else if (picOrderCntType === 1) {
            br.readBit() // delta_pic_order_always_zero_flag
            br.readSE() // offset_for_non_ref_pic
            br.readSE() // offset_for_top_to_bottom_field
            const numRefFramesInCycle = br.readUE()
            for (let i = 0; i < numRefFramesInCycle; i++) {
                br.readSE()
            }
        } else if (picOrderCntType !== 2) {
            return nalu
        }

        const maxNumRefFrames = br.readUE()
        br.readBit() // gaps_in_frame_num_value_allowed_flag
        br.readUE() // pic_width_in_mbs_minus1
        br.readUE() // pic_height_in_map_units_minus1
        if (br.readBit() === 0) {
            br.readBit() // mb_adaptive_frame_field_flag
        }
        br.readBit() // direct_8x8_inference_flag
        if (br.readBit() === 1) {
            br.readUE() // frame_crop_left_offset
            br.readUE() // frame_crop_right_offset
            br.readUE() // frame_crop_top_offset
            br.readUE() // frame_crop_bottom_offset
        }

        const targetDpb = Math.max(1, maxNumRefFrames)
        const vuiFlagPos = br.bitPos
        const vuiPresent = br.readBit()
        const bw = new BitWriter()

        if (vuiPresent === 0) {
            bw.copyBitsFrom(rbsp, 0, vuiFlagPos)
            bw.writeBit(1) // vui_parameters_present_flag = 1
            for (let i = 0; i < 8; i++) {
                bw.writeBit(0) // aspect_ratio..pic_struct absent
            }
            writeZeroReorderRestriction(bw, targetDpb)
            return addEmulationPrevention(bw.toRbspBuffer())
        }

        if (br.readBit() === 1) { // aspect_ratio_info_present_flag
            if (br.readBits(8) === 255) { // Extended_SAR
                br.readBits(32)
            }
        }
        if (br.readBit() === 1) { // overscan_info_present_flag
            br.readBit()
        }
        if (br.readBit() === 1) { // video_signal_type_present_flag
            br.readBits(4) // video_format + video_full_range_flag
            if (br.readBit() === 1) { // colour_description_present_flag
                br.readBits(24)
            }
        }
        if (br.readBit() === 1) { // chroma_loc_info_present_flag
            br.readUE()
            br.readUE()
        }
        if (br.readBit() === 1) { // timing_info_present_flag
            br.readBits(32)
            br.readBits(32)
            br.readBit()
        }
        const nalHrdPresent = br.readBit()
        if (nalHrdPresent === 1) {
            skipHrdParameters(br)
        }
        const vclHrdPresent = br.readBit()
        if (vclHrdPresent === 1) {
            skipHrdParameters(br)
        }
        if (nalHrdPresent === 1 || vclHrdPresent === 1) {
            br.readBit() // low_delay_hrd_flag
        }
        br.readBit() // pic_struct_present_flag

        const bsrFlagPos = br.bitPos
        const bsrPresent = br.readBit()
        if (bsrPresent === 0) {
            bw.copyBitsFrom(rbsp, 0, bsrFlagPos)
            writeZeroReorderRestriction(bw, targetDpb)
            return addEmulationPrevention(bw.toRbspBuffer())
        }

        br.readBit() // motion_vectors_over_pic_boundaries_flag
        br.readUE() // max_bytes_per_pic_denom
        br.readUE() // max_bits_per_mb_denom
        br.readUE() // log2_max_mv_length_horizontal
        br.readUE() // log2_max_mv_length_vertical

        const reorderPos = br.bitPos
        const maxNumReorderFrames = br.readUE()
        br.readUE() // max_dec_frame_buffering
        if (maxNumReorderFrames === 0) {
            return nalu
        }

        bw.copyBitsFrom(rbsp, 0, reorderPos)
        bw.writeUE(0) // max_num_reorder_frames = 0
        bw.writeUE(targetDpb) // max_dec_frame_buffering
        return addEmulationPrevention(bw.toRbspBuffer())
    } catch {
        return nalu
    }
}

export type H264SpsPatchCache = {
    raw: Uint8Array | null
    patched: Uint8Array | null
    unchanged: boolean
}

export function createH264SpsPatchCache(): H264SpsPatchCache {
    return {
        raw: null,
        patched: null,
        unchanged: false,
    }
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
    if (a.length !== b.length) {
        return false
    }
    for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) {
            return false
        }
    }
    return true
}

function findStartCodeLength(data: Uint8Array, pos: number): number {
    if (pos + 3 < data.length && data[pos] === 0 && data[pos + 1] === 0) {
        if (data[pos + 2] === 0 && data[pos + 3] === 1) {
            return 4
        }
        if (data[pos + 2] === 1) {
            return 3
        }
    } else if (pos + 2 < data.length && data[pos] === 0 && data[pos + 1] === 0 && data[pos + 2] === 1) {
        return 3
    }
    return 0
}

type AnnexBNaluEntry = {
    scStart: number
    naluStart: number
    naluEnd: number
    replacement: Uint8Array | null
}

export function patchH264AnnexBKeyFrame(
    data: Uint8Array,
    cache?: H264SpsPatchCache,
): { data: Uint8Array, patched: boolean } {
    const entries: Array<AnnexBNaluEntry> = []
    let pos = 0
    while (pos < data.length) {
        const scLen = findStartCodeLength(data, pos)
        if (scLen > 0) {
            const naluStart = pos + scLen
            if (entries.length > 0) {
                entries[entries.length - 1].naluEnd = pos
            }
            entries.push({
                scStart: pos,
                naluStart,
                naluEnd: data.length,
                replacement: null,
            })
            pos = naluStart
        } else {
            pos += 1
        }
    }

    if (entries.length === 0) {
        return { data, patched: false }
    }

    let anyPatched = false
    for (const entry of entries) {
        const nalu = data.subarray(entry.naluStart, entry.naluEnd)
        if (nalu.length < 4 || (nalu[0] & 0x1f) !== 7) {
            continue
        }

        if (cache && cache.raw && bytesEqual(cache.raw, nalu)) {
            if (!cache.unchanged && cache.patched) {
                entry.replacement = cache.patched
                anyPatched = true
            }
            continue
        }

        const rewritten = patchH264SpsLowLatency(nalu)
        const unchanged = rewritten === nalu
        if (cache) {
            cache.raw = nalu.slice()
            cache.patched = unchanged ? null : rewritten
            cache.unchanged = unchanged
        }
        if (!unchanged) {
            entry.replacement = rewritten
            anyPatched = true
        }
    }

    if (!anyPatched) {
        return { data, patched: false }
    }

    const prefixLen = entries[0].scStart
    let totalLength = prefixLen
    for (const entry of entries) {
        const scLen = entry.naluStart - entry.scStart
        const payloadLen = entry.replacement ? entry.replacement.length : entry.naluEnd - entry.naluStart
        totalLength += scLen + payloadLen
    }

    const out = new Uint8Array(totalLength)
    let offset = 0
    if (prefixLen > 0) {
        out.set(data.subarray(0, prefixLen), offset)
        offset += prefixLen
    }
    for (const entry of entries) {
        const startCode = data.subarray(entry.scStart, entry.naluStart)
        out.set(startCode, offset)
        offset += startCode.length
        const payload = entry.replacement ?? data.subarray(entry.naluStart, entry.naluEnd)
        out.set(payload, offset)
        offset += payload.length
    }

    return { data: out, patched: true }
}
