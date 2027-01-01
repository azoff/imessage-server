//! Diagnostic, off unless QUICKRELAY_LOG is set: saves the QuickRelay messages the backend can't read.
//!
//! rustpush parses every push on the QuickRelay topic as a FaceTime allocation and drops the rest
//! (OpenBubbles/rustpush#49). This redirects that one call, in memory, through `hook`: the backend's
//! own parser still runs and its result is untouched; on an error the message is written to a file.
//! Addresses are for one build of librust_bridge.so (QuickRelayLog.kt checks its hash) and the
//! compiler and plist versions must be the backend's (Cargo.toml, Dockerfile).
use plist::{Dictionary, Value};
use std::ffi::{c_char, c_int, c_void, CStr};
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::OnceLock;

/// `lea rsi,[r12+0xd0]; lea rdi,[rsp+0x2158]; call PARSE`, in FTClient::handle
const SITE: usize = 0x1a0203a;
const CALL: usize = 0x1a0204a;
const PARSE: usize = 0x1414910;
const SITE_BYTES: [u8; 21] = [
    0x49, 0x8d, 0xb4, 0x24, 0xd0, 0, 0, 0, 0x48, 0x8d, 0xbc, 0x24, 0x58, 0x21, 0, 0, 0xe8, 0xc1, 0x28, 0xa1, 0xff,
];
/// The parser's `Err`, in the first word of its result.
const ERR: u64 = 1 << 63;
const MAX_FILES: usize = 200;

type Parse = unsafe extern "C" fn(*mut u64, *const Value);
static PARSER: AtomicUsize = AtomicUsize::new(0);
static SAVED: AtomicUsize = AtomicUsize::new(0);
static DIR: OnceLock<PathBuf> = OnceLock::new();

unsafe extern "C" fn hook(out: *mut u64, message: *const Value) {
    let parse: Parse = std::mem::transmute(PARSER.load(Ordering::Relaxed));
    parse(out, message);
    if *out == ERR {
        let _ = std::panic::catch_unwind(|| save(&*message));
    }
}

fn save(message: &Value) {
    let n = SAVED.fetch_add(1, Ordering::Relaxed);
    let Some(dir) = DIR.get().filter(|_| n < MAX_FILES) else { return };
    let at = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis());
    let mut xml = Vec::new();
    let done = message.to_writer_xml(&mut xml).map_err(|e| e.to_string()).and_then(|_| {
        std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600)
            .open(dir.join(format!("{at}-{n}.plist"))).and_then(|mut f| f.write_all(&xml)).map_err(|e| e.to_string())
    });
    match done {
        Ok(()) => eprintln!("[quickrelay] saved an unread message ({} bytes)", xml.len()),
        Err(e) => eprintln!("[quickrelay] could not save an unread message: {e}"),
    }
}

unsafe extern "C" fn find(info: *mut libc::dl_phdr_info, _: usize, base: *mut c_void) -> c_int {
    let name = (*info).dlpi_name;
    if name.is_null() || !CStr::from_ptr(name).to_bytes().ends_with(b"/librust_bridge.so") {
        return 0;
    }
    *(base as *mut usize) = (*info).dlpi_addr as usize;
    1
}

/// A jump to `hook` within reach of the call's 32-bit offset.
unsafe fn trampoline(near: usize) -> Option<usize> {
    for step in 1..1000usize {
        for hint in [near.checked_sub(step << 20), near.checked_add(step << 20)].into_iter().flatten() {
            let p = libc::mmap((hint & !4095) as *mut c_void, 4096, libc::PROT_READ | libc::PROT_WRITE,
                libc::MAP_PRIVATE | libc::MAP_ANONYMOUS | libc::MAP_FIXED_NOREPLACE, -1, 0);
            if p == libc::MAP_FAILED {
                continue;
            }
            let mut code = vec![0x48, 0xb8]; // mov rax, hook; jmp rax
            code.extend((hook as *const () as usize).to_le_bytes());
            code.extend([0xff, 0xe0]);
            std::ptr::copy_nonoverlapping(code.as_ptr(), p as *mut u8, code.len());
            if libc::mprotect(p, 4096, libc::PROT_READ | libc::PROT_EXEC) != 0 {
                return None;
            }
            return Some(p as usize);
        }
    }
    None
}

/// 0 when the hook is in place. Call once, before the session starts.
#[no_mangle]
pub unsafe extern "C" fn quickrelay_install(dir: *const c_char) -> c_int {
    let mut base = 0usize;
    libc::dl_iterate_phdr(Some(find), &mut base as *mut usize as *mut c_void);
    if base == 0 {
        return 1;
    }
    if std::slice::from_raw_parts((base + SITE) as *const u8, SITE_BYTES.len()) != SITE_BYTES {
        return 2;
    }
    let dir = PathBuf::from(CStr::from_ptr(dir).to_string_lossy().into_owned());
    SAVED.store(std::fs::read_dir(&dir).map_or(0, |d| d.count()), Ordering::Relaxed);
    if DIR.set(dir).is_err() {
        return 3;
    }
    PARSER.store(base + PARSE, Ordering::SeqCst);
    let call = base + CALL;
    let Some(to) = trampoline(call) else { return 4 };
    let Ok(offset) = i32::try_from(to as i64 - (call as i64 + 5)) else { return 4 };
    let page = (call & !4095) as *mut c_void;
    if libc::mprotect(page, 4096, libc::PROT_READ | libc::PROT_WRITE | libc::PROT_EXEC) != 0 {
        return 5;
    }
    // the offset sits inside one aligned word, so it changes in a single store
    let word = &*(((call + 1) & !7) as *const AtomicU64);
    let mut bytes = word.load(Ordering::SeqCst).to_le_bytes();
    let i = (call + 1) & 7;
    bytes[i..i + 4].copy_from_slice(&offset.to_le_bytes());
    word.store(u64::from_le_bytes(bytes), Ordering::SeqCst);
    if libc::mprotect(page, 4096, libc::PROT_READ | libc::PROT_EXEC) != 0 { 6 } else { 0 }
}

/// Offline test: sends a made-up message down the patched call, through the backend's own parser.
/// Its answers depend on what each message holds, so they also prove the layouts agree.
#[no_mangle]
pub unsafe extern "C" fn quickrelay_selftest() -> c_int {
    let call = PARSER.load(Ordering::SeqCst) - PARSE + CALL;
    let offset = ((call + 1) as *const i32).read_unaligned();
    let parse: Parse = std::mem::transmute((call as i64 + 5 + offset as i64) as usize);
    let mut inner = Dictionary::new();
    inner.insert("text".into(), Value::String("nested".into()));
    inner.insert("list".into(), Value::Array(vec![Value::Integer((-7).into()), Value::Real(1.5), Value::Boolean(true)]));
    let mut made_up = Dictionary::new();
    for i in 0..40 {
        made_up.insert(format!("filler{i}"), Value::Data(vec![i; 300]));
    }
    made_up.insert("inner".into(), Value::Dictionary(inner));
    made_up.insert("when".into(), Value::Date(std::time::SystemTime::UNIX_EPOCH.into()));
    let mut failed = 0;
    // each step adds or breaks a field the parser reads: what it complains about has to follow
    for step in 0..3 {
        if step == 1 {
            made_up.insert("qal".into(), Value::Array(vec![]));
        }
        if step == 2 {
            made_up.insert("qal".into(), Value::Boolean(true));
        }
        let message = Value::Dictionary(made_up.clone());
        let mut out = [0u64; 512];
        parse(out.as_mut_ptr(), &message);
        // Err(Box<ErrorImpl>): plist's error is a box of a kind; Serde(String) holds the text
        let text = if out[0] == ERR { error_text(out[1] as *const u64) } else { "parsed".into() };
        eprintln!("[quickrelay] selftest {step}: {text}");
        failed += (out[0] != ERR) as c_int;
    }
    failed
}

unsafe fn error_text(error: *const u64) -> String {
    (&*(&error as *const *const u64 as *const plist::Error)).to_string()
}
