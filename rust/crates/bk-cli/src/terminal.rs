//! The real terminal: standard input, output and error, raw mode, and the window's size.
//!
//! Raw mode is always given back: a guard restores the terminal when it is dropped, and a handler
//! restores it when a signal ends the program, so Ctrl-C leaves the terminal as it was.

use std::{
    io::{self, Read},
    mem::MaybeUninit,
    sync::atomic::{AtomicBool, Ordering},
};

use crate::context::{Input, Line, Output};

/// Set by the handler of a prompt when Ctrl-C arrives.
static INTERRUPTED: AtomicBool = AtomicBool::new(false);
/// The same state, as a plain static the handler may read without a lock.
static mut RESTORE: Option<libc::termios> = None;

/// Whether a file descriptor is a terminal.
pub fn is_tty(fd: i32) -> bool {
    // SAFETY: `isatty` only reads the descriptor's kind.
    unsafe { libc::isatty(fd) == 1 }
}

/// Columns and rows of the terminal on a descriptor.
pub fn window_size(fd: i32) -> Option<(usize, usize)> {
    let mut size = MaybeUninit::<libc::winsize>::zeroed();
    // SAFETY: TIOCGWINSZ writes one `winsize` into the buffer we give it.
    let status = unsafe { libc::ioctl(fd, libc::TIOCGWINSZ, size.as_mut_ptr()) };
    if status != 0 {
        return None;
    }
    // SAFETY: the ioctl succeeded, so the structure is filled.
    let size = unsafe { size.assume_init() };
    (size.ws_col > 0 && size.ws_row > 0).then_some((usize::from(size.ws_col), usize::from(size.ws_row)))
}

extern "C" fn give_back(signal: libc::c_int) {
    // SAFETY: `tcsetattr`, `signal` and `raise` are async-signal-safe; RESTORE is written before the handler is installed
    // and not changed while it is.
    unsafe {
        if let Some(saved) = (*std::ptr::addr_of!(RESTORE)).as_ref() {
            libc::tcsetattr(0, libc::TCSANOW, saved);
        }
        libc::signal(signal, libc::SIG_DFL);
        libc::raise(signal);
    }
}

extern "C" fn interrupted(_: libc::c_int) {
    INTERRUPTED.store(true, Ordering::SeqCst);
}

fn set_handler(signal: libc::c_int, handler: extern "C" fn(libc::c_int), flags: libc::c_int) -> Option<libc::sigaction> {
    // SAFETY: a zeroed `sigaction` with a handler and without SA_RESTART (so a blocked read returns EINTR) is valid.
    unsafe {
        let mut action: libc::sigaction = std::mem::zeroed();
        action.sa_sigaction = handler as usize;
        action.sa_flags = flags;
        libc::sigemptyset(&mut action.sa_mask);
        let mut old = MaybeUninit::<libc::sigaction>::zeroed();
        (libc::sigaction(signal, &action, old.as_mut_ptr()) == 0).then(|| old.assume_init())
    }
}

/// Whether the signal does what the system does with it.
fn unwatched(signal: libc::c_int) -> bool {
    let mut now = MaybeUninit::<libc::sigaction>::zeroed();
    // SAFETY: with no new action, `sigaction` only writes the present one into the structure given.
    unsafe { libc::sigaction(signal, std::ptr::null(), now.as_mut_ptr()) == 0 && now.assume_init().sa_sigaction == libc::SIG_DFL }
}

/// The settings of the terminal on standard input, when it is one.
fn settings() -> Option<libc::termios> {
    let mut term = MaybeUninit::<libc::termios>::zeroed();
    // SAFETY: tcgetattr fills the structure on success, which is checked.
    unsafe { (libc::tcgetattr(0, term.as_mut_ptr()) == 0).then(|| term.assume_init()) }
}

fn reset_handler(signal: libc::c_int, old: &Option<libc::sigaction>) {
    if let Some(old) = old {
        // SAFETY: puts back the action the same signal had.
        unsafe {
            libc::sigaction(signal, old, std::ptr::null_mut());
        }
    }
}

/// While it lives, Ctrl-C does not end the program: [`Interrupt::taken`] says that it was pressed. A command that has
/// work running on the service uses it to stop that work first. A second Ctrl-C ends the program at once, for a person who
/// doesn't want to wait for that.
pub struct Interrupt {
    old: Option<libc::sigaction>,
}

impl Interrupt {
    /// Starts watching for Ctrl-C.
    pub fn watch() -> Self {
        INTERRUPTED.store(false, Ordering::SeqCst);
        Self { old: set_handler(libc::SIGINT, interrupted, libc::SA_RESETHAND) }
    }

    /// Whether Ctrl-C came since the last call.
    pub fn taken(&self) -> bool {
        INTERRUPTED.swap(false, Ordering::SeqCst)
    }
}

impl Drop for Interrupt {
    fn drop(&mut self) {
        reset_handler(libc::SIGINT, &self.old);
    }
}

/// Raw mode on standard input, until it is dropped. Keys arrive one by one and are not shown. Ctrl-C
/// is a key too (`signals` off), unless `signals` is on.
pub struct Raw {
    saved: libc::termios,
    old: [Option<libc::sigaction>; 3],
}

const SIGNALS: [libc::c_int; 3] = [libc::SIGTERM, libc::SIGHUP, libc::SIGQUIT];

impl Raw {
    /// Enters raw mode, or says why not. `keep_output` leaves output processing on (the screen of the dashboard is
    /// written with plain line ends).
    pub fn enter() -> io::Result<Self> {
        let mut term = MaybeUninit::<libc::termios>::zeroed();
        // SAFETY: tcgetattr fills the structure on success.
        if unsafe { libc::tcgetattr(0, term.as_mut_ptr()) } != 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: filled by the successful call above.
        let saved = unsafe { term.assume_init() };
        let mut raw = saved;
        raw.c_lflag &= !(libc::ECHO | libc::ICANON | libc::ISIG | libc::IEXTEN);
        raw.c_iflag &= !(libc::IXON | libc::ICRNL | libc::INLCR | libc::ISTRIP | libc::BRKINT);
        raw.c_cc[libc::VMIN] = 1;
        raw.c_cc[libc::VTIME] = 0;
        // SAFETY: written before the handlers that read it are installed.
        unsafe {
            *std::ptr::addr_of_mut!(RESTORE) = Some(saved);
        }
        // A signal that something watches already (the dashboard) is left to it.
        let old = SIGNALS.map(|signal| if unwatched(signal) { set_handler(signal, give_back, 0) } else { None });
        // SAFETY: a valid termios, derived from the one the terminal gave.
        if unsafe { libc::tcsetattr(0, libc::TCSANOW, &raw) } != 0 {
            let error = io::Error::last_os_error();
            for (signal, old) in SIGNALS.iter().zip(&old) {
                reset_handler(*signal, old);
            }
            return Err(error);
        }
        Ok(Self { saved, old })
    }
}

impl Drop for Raw {
    fn drop(&mut self) {
        // SAFETY: puts back the state the terminal had when we entered.
        unsafe {
            libc::tcsetattr(0, libc::TCSANOW, &self.saved);
        }
        for (signal, old) in SIGNALS.iter().zip(&self.old) {
            reset_handler(*signal, old);
        }
    }
}

/// Set by the handler of the window-size signal.
static RESIZED: AtomicBool = AtomicBool::new(false);
/// Set by the handler of the signals that ask the program to end.
static TERMINATED: AtomicBool = AtomicBool::new(false);

extern "C" fn resized(_: libc::c_int) {
    RESIZED.store(true, Ordering::SeqCst);
}

extern "C" fn terminated(_: libc::c_int) {
    TERMINATED.store(true, Ordering::SeqCst);
}

/// Whether the program was asked to end, while a [`Watch`] lives.
pub fn asked_to_end() -> bool {
    TERMINATED.load(Ordering::SeqCst)
}

/// While it lives, a change of the window's size and a request to end (SIGTERM, SIGHUP) do not act by themselves: the
/// program asks [`Watch::resized`] and [`asked_to_end`] and ends in its own way, so a full-screen program can give the
/// screen back. When it is dropped the terminal has the settings it had before, whatever changed them since.
pub struct Watch {
    old: [(libc::c_int, Option<libc::sigaction>); 3],
    found: Option<libc::termios>,
}

impl Watch {
    pub fn start() -> Self {
        RESIZED.store(false, Ordering::SeqCst);
        TERMINATED.store(false, Ordering::SeqCst);
        Self {
            found: settings(),
            old: [
                (libc::SIGWINCH, set_handler(libc::SIGWINCH, resized, 0)),
                (libc::SIGTERM, set_handler(libc::SIGTERM, terminated, 0)),
                (libc::SIGHUP, set_handler(libc::SIGHUP, terminated, 0)),
            ],
        }
    }

    /// Whether the window changed size since the last call.
    pub fn resized(&self) -> bool {
        RESIZED.swap(false, Ordering::SeqCst)
    }
}

impl Drop for Watch {
    fn drop(&mut self) {
        if let Some(found) = &self.found {
            // SAFETY: puts back the settings the terminal had.
            unsafe {
                libc::tcsetattr(0, libc::TCSANOW, found);
            }
        }
        for (signal, old) in &self.old {
            reset_handler(*signal, old);
        }
    }
}

/// Waits up to `millis` for standard input to have something to read. False when the time ran out or a signal came.
pub fn wait_readable(millis: i32) -> bool {
    let mut poll = libc::pollfd { fd: 0, events: libc::POLLIN, revents: 0 };
    // SAFETY: polls one descriptor, given by a valid structure.
    let ready = unsafe { libc::poll(&mut poll, 1, millis) };
    ready > 0 && poll.revents & (libc::POLLIN | libc::POLLHUP) != 0
}

/// Reads up to 4 KiB from standard input; `None` at the end of input, and an `Interrupted` error when a signal came.
pub fn read_some(buffer: &mut [u8]) -> io::Result<usize> {
    // SAFETY: reads into a buffer of the length given.
    let count = unsafe { libc::read(0, buffer.as_mut_ptr().cast(), buffer.len()) };
    if count < 0 { Err(io::Error::last_os_error()) } else { Ok(count as usize) }
}

/// A standard stream's output: written at once, and quietly dropped when the reader has gone.
pub struct Stream {
    fd: i32,
}

impl Stream {
    pub fn stdout() -> Self {
        Self { fd: 1 }
    }
    pub fn stderr() -> Self {
        Self { fd: 2 }
    }
}

impl Output for Stream {
    fn write(&mut self, text: &str) {
        let mut bytes = text.as_bytes();
        while !bytes.is_empty() {
            // SAFETY: writes from a buffer of the length given.
            let count = unsafe { libc::write(self.fd, bytes.as_ptr().cast(), bytes.len()) };
            if count < 0 {
                let error = io::Error::last_os_error();
                match error.kind() {
                    io::ErrorKind::Interrupted => continue,
                    // A reader that went away (`| head`) ends the program quietly.
                    io::ErrorKind::BrokenPipe => std::process::exit(0),
                    io::ErrorKind::WouldBlock => {
                        std::thread::sleep(std::time::Duration::from_millis(1));
                        continue;
                    }
                    _ => return,
                }
            }
            bytes = &bytes[count as usize..];
        }
    }
    fn is_tty(&self) -> bool {
        is_tty(self.fd)
    }
    fn size(&self) -> Option<(usize, usize)> {
        window_size(self.fd)
    }
}

/// Standard input.
#[derive(Default)]
pub struct Stdin {
    held: Vec<u8>,
}

impl Stdin {
    pub fn new() -> Self {
        Self::default()
    }

    /// One line from a pipe: what arrives until an end of line. The rest of what arrived with it is dropped, as a line
    /// reader that is closed after its answer drops it.
    fn piped_line(&mut self) -> io::Result<Line> {
        let mut text = std::mem::take(&mut self.held);
        let mut chunk = [0u8; 65536];
        loop {
            if let Some(at) = text.iter().position(|byte| *byte == b'\n') {
                let line = String::from_utf8_lossy(&text[..at]).trim_end_matches('\r').to_owned();
                // What follows the line is the next question's answer.
                self.held = text[at + 1..].to_vec();
                return Ok(Line::Answer(line));
            }
            match read_some(&mut chunk) {
                Ok(0) => {
                    return Ok(if text.is_empty() { Line::Ended } else { Line::Answer(String::from_utf8_lossy(&text).into_owned()) });
                }
                Ok(count) => text.extend_from_slice(&chunk[..count]),
                Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
                Err(error) => return Err(error),
            }
        }
    }

    /// One line typed at the terminal, shown as it is typed. Ctrl-C ends the question.
    fn typed_line(&mut self) -> io::Result<Line> {
        INTERRUPTED.store(false, Ordering::SeqCst);
        let old = set_handler(libc::SIGINT, interrupted, 0);
        let mut text = Vec::new();
        let mut chunk = [0u8; 4096];
        let result = loop {
            match read_some(&mut chunk) {
                Ok(0) => break Ok(if text.is_empty() { Line::Ended } else { Line::Answer(String::from_utf8_lossy(&text).into_owned()) }),
                Ok(count) => {
                    text.extend_from_slice(&chunk[..count]);
                    if let Some(at) = text.iter().position(|byte| *byte == b'\n') {
                        break Ok(Line::Answer(String::from_utf8_lossy(&text[..at]).into_owned()));
                    }
                }
                Err(error) if error.kind() == io::ErrorKind::Interrupted => {
                    if INTERRUPTED.load(Ordering::SeqCst) {
                        break Ok(Line::Ended);
                    }
                }
                Err(error) => break Err(error),
            }
        };
        reset_handler(libc::SIGINT, &old);
        result
    }

    /// One line typed without showing it. Backspace, Ctrl-U and paste work; Ctrl-C and Ctrl-D end the question.
    fn secret_line(&mut self) -> io::Result<Line> {
        let _raw = Raw::enter()?;
        let mut text: Vec<u8> = Vec::new();
        let mut chunk = [0u8; 4096];
        loop {
            let count = match read_some(&mut chunk) {
                Ok(0) => return Ok(Line::Ended),
                Ok(count) => count,
                Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                Err(error) => return Err(error),
            };
            let mut escape = false;
            for &byte in &chunk[..count] {
                if escape {
                    // An arrow key or another sequence: skip it, up to its final letter.
                    if byte.is_ascii_alphabetic() || byte == b'~' {
                        escape = false;
                    }
                    continue;
                }
                match byte {
                    0x1b => escape = true,
                    b'\r' | b'\n' => return Ok(Line::Answer(String::from_utf8_lossy(&text).into_owned())),
                    0x03 => return Ok(Line::Ended),
                    0x04 if text.is_empty() => return Ok(Line::Ended),
                    0x04 => {}
                    0x7f | 0x08 => {
                        // One character, not one byte.
                        while text.pop().is_some_and(|last| last & 0xc0 == 0x80) {}
                    }
                    0x15 => text.clear(),
                    byte if byte >= 0x20 => text.push(byte),
                    _ => {}
                }
            }
        }
    }
}

impl Input for Stdin {
    fn is_tty(&self) -> bool {
        is_tty(0)
    }

    fn read_all(&mut self) -> io::Result<String> {
        let mut bytes = std::mem::take(&mut self.held);
        io::stdin().lock().read_to_end(&mut bytes)?;
        Ok(String::from_utf8_lossy(&bytes).into_owned())
    }

    fn read_line(&mut self, question: &str, err: &mut dyn Output) -> io::Result<Line> {
        err.write(question);
        if is_tty(0) { self.typed_line() } else { self.piped_line() }
    }

    fn read_hidden(&mut self, question: &str, err: &mut dyn Output) -> io::Result<Line> {
        err.write(question);
        if is_tty(0) { self.secret_line() } else { self.piped_line() }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_first_interrupt_is_told_and_the_second_ends_the_program() {
        let watch = Interrupt::watch();
        assert!(!unwatched(libc::SIGINT));
        // SAFETY: the signal goes to this thread, whose handler only sets a flag.
        unsafe { libc::raise(libc::SIGINT) };
        assert!(watch.taken());
        assert!(!watch.taken());
        assert!(unwatched(libc::SIGINT), "the next one does what the system does with it");
    }
}
