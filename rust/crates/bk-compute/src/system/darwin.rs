//! Process accounting for hosts that can inspect their own children but cannot run ps.

use super::Proc;
use std::{io, mem::MaybeUninit};

fn pids() -> io::Result<Vec<i32>> {
    // SAFETY: a null output and zero length request only the count.
    let count = unsafe { libc::proc_listallpids(std::ptr::null_mut(), 0) };
    if count <= 0 {
        return Err(io::Error::last_os_error());
    }
    // Allow for processes starting since the count. Never use a truncated process tree.
    let mut pids = vec![0i32; (count as usize + 128).min(100_000)];
    let bytes = size_of_val(pids.as_slice()) as i32;
    // SAFETY: bytes is the size of the writable buffer. The result counts pids.
    let n = unsafe { libc::proc_listallpids(pids.as_mut_ptr().cast(), bytes) };
    if n <= 0 {
        return Err(io::Error::last_os_error());
    }
    if n as usize >= pids.len() {
        return Err(io::Error::other("incomplete process list"));
    }
    pids.truncate(n as usize);
    Ok(pids)
}

// Preserve the LC_ALL=C ps lstart identity (split_whitespace normalises the day).
fn birth(start: u64) -> Option<String> {
    const DAYS: [&str; 7] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    const MONTHS: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    let seconds = libc::time_t::try_from(start).ok()?;
    let mut time = MaybeUninit::uninit();
    // SAFETY: localtime_r writes a complete tm to this stack slot on success.
    let time = unsafe { libc::localtime_r(&seconds, time.as_mut_ptr()).as_ref()? };
    let day = DAYS.get(time.tm_wday as usize)?;
    let month = MONTHS.get(time.tm_mon as usize)?;
    Some(format!("{day} {month} {} {:02}:{:02}:{:02} {}", time.tm_mday, time.tm_hour, time.tm_min, time.tm_sec, time.tm_year + 1900))
}

fn row(pid: i32, ms_per_tick: f64) -> Option<Proc> {
    let mut raw = MaybeUninit::<libc::proc_taskallinfo>::uninit();
    let size = size_of_val(&raw) as i32;
    // SAFETY: PROC_PIDTASKALLINFO fills exactly proc_taskallinfo. Never use a partial result.
    let info = unsafe {
        if libc::proc_pidinfo(pid, libc::PROC_PIDTASKALLINFO, 0, raw.as_mut_ptr().cast(), size) != size {
            return None;
        }
        raw.assume_init()
    };
    let bsd = info.pbsd;
    let task = info.ptinfo;
    if bsd.pbi_status == libc::SZOMB || bsd.pbi_pid != pid as u32 {
        return None;
    }
    Some(Proc {
        pid: pid.into(),
        parent: bsd.pbi_ppid.into(),
        group: Some(bsd.pbi_pgid.into()),
        birth: birth(bsd.pbi_start_tvsec)?,
        running: task.pti_numrunning > 0,
        cpu_ms: (task.pti_total_user as f64 + task.pti_total_system as f64) * ms_per_tick,
        memory: task.pti_resident_size as f64,
        unread: 0,
    })
}

// Same Darwin ABI as the process fields above. Keep the platform-only dependency in libc.
#[allow(deprecated)]
pub(super) fn processes(pid: Option<i64>) -> io::Result<Vec<Proc>> {
    let mut base = libc::mach_timebase_info { numer: 0, denom: 0 };
    // SAFETY: the kernel writes into a valid timebase value.
    if unsafe { libc::mach_timebase_info(&mut base) } != 0 || base.denom == 0 {
        return Err(io::Error::other("no process timebase"));
    }
    let ms = f64::from(base.numer) / f64::from(base.denom) / 1_000_000.0;
    Ok(match pid {
        Some(id) => i32::try_from(id).ok().filter(|id| *id > 0).and_then(|id| row(id, ms)).into_iter().collect(),
        None => pids()?.into_iter().filter(|id| *id > 0).filter_map(|id| row(id, ms)).collect(),
    })
}

#[cfg(test)]
mod tests {
    #[tokio::test]
    async fn single_pid_and_tree_agree_with_the_existing_lease_identity() {
        let pid = i64::from(std::process::id());
        let own = super::processes(Some(pid)).unwrap().pop().unwrap();
        let tree = super::processes(None).unwrap().into_iter().find(|row| row.pid == pid).unwrap();
        let previous = super::super::processes(Some(pid)).await.unwrap().pop().unwrap();
        for row in [tree, previous] {
            assert_eq!(row.birth, own.birth);
            assert_eq!(row.parent, own.parent);
            assert_eq!(row.group, own.group);
        }
        assert!(own.memory > 0.0 && own.cpu_ms > 0.0);
        assert!(super::processes(Some(-1)).unwrap().is_empty());
    }
}
