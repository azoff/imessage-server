//! Diagnostic, off unless PUSH_LOG is set: records every push Apple sends, before the backend reads it.
//!
//! The backend's receive loop copies each decoded push once (a memcpy) before handing it on. This
//! points that one call, in memory, at `hook`, which makes the same copy and records the push.
//! Addresses are for one build of librust_bridge.so (PushLog.kt checks its hash) and the compiler
//! and plist versions must be the backend's (Cargo.toml, Dockerfile).
use base64::Engine;
use plist::{Dictionary, Value};
use std::ffi::{c_char, c_int, c_void, CStr};
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{sync_channel, SyncSender};
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};

/// `mov edx,0xb0; call [rip+MEMCPY]`, after the loop has checked that it decoded a message
const SITE: usize = 0x15f6f30;
const CALL: usize = 0x15f6f35;
const SITE_BYTES: [u8; 11] = [0xba, 0xb0, 0, 0, 0, 0xff, 0x15, 0x1d, 0xee, 0x68, 0x02];

// APSMessage, as FTClient::handle reads it: 0xb0 bytes, first word below this for a notification
const SIZE: usize = 0xb0;
const OTHER_KINDS: u64 = (1 << 63) + 1;
const PAYLOAD: usize = 0x20;
const TOPIC: usize = 0x74;

type Record = (u128, Vec<u8>);
static OUT: OnceLock<SyncSender<Record>> = OnceLock::new();
static BASE: AtomicUsize = AtomicUsize::new(0);

unsafe extern "C" fn hook(to: *mut c_void, message: *const c_void, size: usize) -> *mut c_void {
    libc::memcpy(to, message, size);
    if size == SIZE && *(message as *const u64) < OTHER_KINDS {
        let _ = std::panic::catch_unwind(|| record(message as *const u8));
    }
    to
}

unsafe fn record(message: *const u8) {
    let Some(out) = OUT.get() else { return };
    let at = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis());
    let topic: String = std::slice::from_raw_parts(message.add(TOPIC), 20).iter().map(|b| format!("{b:02x}")).collect();
    let mut body = Vec::new();
    let plist = match (*(message.add(PAYLOAD) as *const Value)).to_writer_binary(&mut body) {
        Ok(()) => format!("\"plist\":\"{}\"", base64::engine::general_purpose::STANDARD.encode(&body)),
        Err(_) => "\"error\":\"payload not serializable\"".into(),
    };
    // never waits: this is the connection's own thread
    let _ = out.try_send((at, format!("{{\"at\":{at},\"topic\":\"{topic}\",{plist}}}\n").into_bytes()));
}

/// Days since 1970 -> YYYY-MM-DD (Howard Hinnant's civil_from_days).
fn day(ms: u128) -> String {
    let z = (ms / 86_400_000) as i64 + 719_468;
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    format!("{:04}-{:02}-{:02}", yoe + z.div_euclid(146_097) * 400 + (m <= 2) as i64, m, doy - (153 * mp + 2) / 5 + 1)
}

unsafe extern "C" fn find(info: *mut libc::dl_phdr_info, _: usize, base: *mut c_void) -> c_int {
    let name = (*info).dlpi_name;
    if name.is_null() || !CStr::from_ptr(name).to_bytes().ends_with(b"/librust_bridge.so") {
        return 0;
    }
    *(base as *mut usize) = (*info).dlpi_addr as usize;
    1
}

/// A read-only page holding the address of `hook`, within reach of the call's 32-bit offset.
unsafe fn slot(near: usize) -> Option<usize> {
    for step in 1..1000usize {
        for hint in [near.checked_sub(step << 20), near.checked_add(step << 20)].into_iter().flatten() {
            let p = libc::mmap((hint & !4095) as *mut c_void, 4096, libc::PROT_READ | libc::PROT_WRITE,
                libc::MAP_PRIVATE | libc::MAP_ANONYMOUS | libc::MAP_FIXED_NOREPLACE, -1, 0);
            if p != libc::MAP_FAILED {
                *(p as *mut usize) = hook as *const () as usize;
                return (libc::mprotect(p, 4096, libc::PROT_READ) == 0).then_some(p as usize);
            }
        }
    }
    None
}

/// 0 when the hook is in place. Call once, before the backend connects: the patch isn't atomic.
#[no_mangle]
pub unsafe extern "C" fn push_log_install(dir: *const c_char) -> c_int {
    let mut base = 0usize;
    libc::dl_iterate_phdr(Some(find), &mut base as *mut usize as *mut c_void);
    if base == 0 {
        return 1;
    }
    if std::slice::from_raw_parts((base + SITE) as *const u8, SITE_BYTES.len()) != SITE_BYTES {
        return 2;
    }
    let dir = PathBuf::from(CStr::from_ptr(dir).to_string_lossy().into_owned());
    let (send, receive) = sync_channel::<Record>(1000);
    let writer = std::thread::Builder::new().name("push-log".into()).spawn(move || {
        for (at, line) in receive {
            let file = dir.join(format!("{}.push.jsonl", day(at)));
            let wrote = std::fs::OpenOptions::new().append(true).create(true).mode(0o600).open(file).and_then(|mut f| f.write_all(&line));
            if let Err(e) = wrote {
                eprintln!("[push-log] could not write: {e}");
            }
        }
    });
    if writer.is_err() || OUT.set(send).is_err() {
        return 3;
    }
    BASE.store(base, Ordering::SeqCst);
    let call = base + CALL;
    let Some(to) = slot(call) else { return 4 };
    let Ok(offset) = i32::try_from(to as i64 - (call as i64 + 6)) else { return 4 };
    let page = (call & !4095) as *mut c_void;
    if libc::mprotect(page, 4096, libc::PROT_READ | libc::PROT_WRITE | libc::PROT_EXEC) != 0 {
        return 5;
    }
    ((call + 2) as *mut i32).write_unaligned(offset);
    if libc::mprotect(page, 4096, libc::PROT_READ | libc::PROT_EXEC) != 0 { 6 } else { 0 }
}

/// Offline test: made-up pushes down the patched call. The copy must be exact; what was recorded is
/// for the caller to compare. The last one isn't a notification and must not be recorded.
#[no_mangle]
pub unsafe extern "C" fn push_log_selftest() -> c_int {
    let call = BASE.load(Ordering::SeqCst) + CALL;
    let offset = ((call + 2) as *const i32).read_unaligned();
    let target = *((call as i64 + 6 + offset as i64) as *const usize);
    let copy: unsafe extern "C" fn(*mut c_void, *const c_void, usize) -> *mut c_void = std::mem::transmute(target);
    for (n, first) in [(0u8, 1u64 << 63), (1, 24), (2, OTHER_KINDS)] {
        let mut payload = Dictionary::new();
        payload.insert("n".into(), Value::Integer(n.into()));
        payload.insert("data".into(), Value::Data((0..=255).collect()));
        payload.insert("list".into(), Value::Array(vec![Value::Real(1.5), Value::Boolean(true), Value::String("é".into())]));
        let mut message = [0u64; SIZE / 8];
        let p = message.as_mut_ptr() as *mut u8;
        message[0] = first;
        std::ptr::write_bytes(p.add(TOPIC), 0xa0 + n, 20);
        std::ptr::write(p.add(PAYLOAD) as *mut Value, Value::Dictionary(payload));
        let mut out = [0u64; SIZE / 8];
        if copy(out.as_mut_ptr() as *mut c_void, p as *const c_void, SIZE) != out.as_mut_ptr() as *mut c_void || out != message {
            return 1;
        }
    }
    0
}
