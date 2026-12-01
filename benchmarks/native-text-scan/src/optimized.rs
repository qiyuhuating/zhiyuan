use super::{Counts, is_han, js_whitespace, scan};

#[inline]
fn newline(result: &mut Counts, offsets: &mut [u32], end: usize) {
    result.lines += 1;
    if result.lines % 128 == 0 {
        offsets[result.checkpoints as usize] = end as u32;
        result.checkpoints += 1;
    }
}

#[inline]
fn count_word(state: &mut u8, result: &mut Counts, c: char) {
    if c.is_ascii_alphanumeric() {
        if *state == 0 { result.words += 1; *state = 1; }
        else if *state == 2 { *state = 3; }
    } else {
        *state = if c == '\'' && *state == 1 { 2 } else { 0 };
    }
}

#[cfg(target_arch = "aarch64")]
#[target_feature(enable = "neon")]
unsafe fn ascii_block(bytes: &[u8], i: usize, state: &mut u8, result: &mut Counts, offsets: &mut [u32]) -> bool {
    use std::arch::aarch64::*;
    // The caller proves the 16-byte load is in bounds.
    let v = unsafe { vld1q_u8(bytes.as_ptr().add(i)) };
    let splat = |x| vdupq_n_u8(x);
    if vmaxvq_u8(v) >= 128 || vmaxvq_u8(vceqq_u8(v, splat(b'\''))) != 0 { return false; }
    let digits = vcleq_u8(vsubq_u8(v, splat(b'0')), splat(9));
    let letters = vcleq_u8(vsubq_u8(vorrq_u8(v, splat(32)), splat(b'a')), splat(25));
    let alnum = vorrq_u8(digits, letters);
    let previous = vextq_u8::<15>(splat(if *state == 0 { 0 } else { 255 }), alnum);
    let starts = vbicq_u8(alnum, previous);
    let count = |mask| u64::from(vaddvq_u8(vshrq_n_u8::<7>(mask)));
    result.words += count(starts);
    *state = if vgetq_lane_u8::<15>(alnum) == 0 { 0 }
        else if vminvq_u8(alnum) == 255 && (*state == 2 || *state == 3) { 3 }
        else { 1 };
    let whitespace = vorrq_u8(vceqq_u8(v, splat(b' ')), vcleq_u8(vsubq_u8(v, splat(9)), splat(4)));
    result.non_whitespace += 16 - count(whitespace);
    let lines = count(vceqq_u8(v, splat(b'\n')));
    if (result.lines + lines) / 128 != result.lines / 128 {
        for (j, &byte) in bytes[i..i+16].iter().enumerate() {
            if byte == b'\n' { newline(result, offsets, i+j+1); }
        }
    } else {
        result.lines += lines;
    }
    true
}

pub fn scan_fast(bytes: &[u8], offsets: &mut [u32], prefer_neon: bool) -> Counts {
    // Keep the reference lossy decoder for invalid UTF-8; byte offsets must
    // always describe the original source rather than replacement characters.
    let Ok(text) = std::str::from_utf8(bytes) else { return scan(bytes, offsets); };
    #[cfg(target_arch = "aarch64")]
    let neon = prefer_neon && std::arch::is_aarch64_feature_detected!("neon");
    #[cfg(not(target_arch = "aarch64"))]
    let _ = prefer_neon;
    let mut result = Counts { lines:0, han:0, non_whitespace:0, words:0, checkpoints:1 };
    offsets[0] = 0;
    let mut state = 0u8;
    let mut i = 0usize;
    #[cfg(target_arch = "aarch64")]
    let mut next_vector_at = 0usize;
    while i < bytes.len() {
        let byte = bytes[i];
        if byte < 128 {
            #[cfg(target_arch = "aarch64")]
            if neon && i >= next_vector_at && bytes.len()-i >= 16 {
                if unsafe { ascii_block(bytes, i, &mut state, &mut result, offsets) } {
                    i += 16;
                    continue;
                }
                next_vector_at = i+16;
            }
            if !matches!(byte, 9..=13 | 32) { result.non_whitespace += 1; }
            count_word(&mut state, &mut result, byte as char);
            i += 1;
            if byte == b'\n' { newline(&mut result, offsets, i); }
        } else {
            let c = text[i..].chars().next().expect("valid UTF-8 boundary");
            if !js_whitespace(c) { result.non_whitespace += 1; }
            let cp = c as u32;
            // Common Han blocks are contiguous in the pinned Unicode table.
            if matches!(cp, 0x3400..=0x4dbf | 0x4e00..=0x9fff) || is_han(cp) { result.han += 1; }
            state = 0;
            i += c.len_utf8();
        }
    }
    if !bytes.is_empty() && bytes.last() != Some(&b'\n') { result.lines += 1; }
    result
}
