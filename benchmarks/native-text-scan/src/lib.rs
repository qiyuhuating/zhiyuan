include!("han_ranges.rs");
mod optimized;

#[repr(C)]
#[derive(Debug,PartialEq,Eq)]
pub struct Counts {
    pub lines: u64,
    pub han: u64,
    pub non_whitespace: u64,
    pub words: u64,
    pub checkpoints: u64,
}

#[inline]
fn is_han(c: u32) -> bool {
    if c < 0x2e80 { return false; }
    let i = HAN.partition_point(|&(_, end)| end < c);
    HAN.get(i).is_some_and(|&(start, _)| start <= c)
}

#[inline]
fn js_whitespace(c: char) -> bool {
    matches!(c, '\u{0009}'..='\u{000d}' | ' ' | '\u{00a0}' | '\u{1680}'
        | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}'
        | '\u{205f}' | '\u{3000}' | '\u{feff}')
}

fn scan(bytes: &[u8], offsets: &mut [u32]) -> Counts {
    let mut result = Counts { lines: 0, han: 0, non_whitespace: 0, words: 0, checkpoints: 1 };
    offsets[0] = 0;
    for (i, &byte) in bytes.iter().enumerate() {
        if byte == b'\n' {
            result.lines += 1;
            if result.lines % 128 == 0 {
                offsets[result.checkpoints as usize] = (i + 1) as u32;
                result.checkpoints += 1;
            }
        }
    }
    if !bytes.is_empty() && bytes.last() != Some(&b'\n') { result.lines += 1; }
    let text = String::from_utf8_lossy(bytes);
    let mut word_state = 0u8;
    for c in text.chars() {
        if !js_whitespace(c) { result.non_whitespace += 1; }
        if is_han(c as u32) { result.han += 1; }
        if c.is_ascii_alphanumeric() {
            if word_state == 0 { result.words += 1; word_state = 1; }
            else if word_state == 2 { word_state = 3; }
        } else {
            word_state = if c == '\'' && word_state == 1 { 2 } else { 0 };
        }
    }
    result
}

/// # Safety
/// The bridge must provide readable input, aligned writable offsets with
/// length >= len / 128 + 1, and one writable Counts. Buffers must not overlap.
#[no_mangle]
pub unsafe extern "C" fn zhiyuan_scan(data: *const u8, len: usize, offsets: *mut u32, capacity: usize, out: *mut Counts, mode: u32) -> bool {
    if len > u32::MAX as usize || capacity < len / 128 + 1 || offsets.is_null() || out.is_null() || (len > 0 && data.is_null()) { return false; }
    let bytes = if len == 0 { &[] } else { unsafe { std::slice::from_raw_parts(data, len) } };
    let checkpoints = unsafe { std::slice::from_raw_parts_mut(offsets, capacity) };
    let result = match mode { 0 => scan(bytes, checkpoints), 1 => optimized::scan_fast(bytes, checkpoints, false), 2 => optimized::scan_fast(bytes, checkpoints, true), _ => return false };
    unsafe { out.write(result); }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn metrics_and_checkpoints() {
        let input = "林月\r\nDon't a'b'c 🐉\u{feff}\n".repeat(128);
        let mut offsets = vec![0; input.len()/128+1];
        let counts = scan(input.as_bytes(), &mut offsets);
        assert_eq!(counts.lines, 256);
        assert_eq!(counts.han, 256);
        assert_eq!(counts.words, 384);
        assert_eq!(counts.checkpoints, 3);
        assert_eq!(offsets[2], input.len() as u32);
        for neon in [false,true] {
            let mut candidate = vec![0; offsets.len()];
            assert_eq!(optimized::scan_fast(input.as_bytes(), &mut candidate, neon), counts);
            assert_eq!(candidate, offsets);
        }
    }
}
