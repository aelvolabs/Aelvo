use serde::Serialize;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerResourceSnapshot {
    pub source: &'static str,
    pub platform: &'static str,
    pub arch: &'static str,
    pub cpu_count: usize,
    pub total_memory_bytes: u64,
    pub available_memory_bytes: u64,
    pub worker_rss_bytes: u64,
}

#[cfg(windows)]
mod platform_mem {
    use std::ffi::c_void;

    #[repr(C)]
    struct MemoryStatusEx {
        dw_length: u32,
        dw_memory_load: u32,
        ull_total_phys: u64,
        ull_avail_phys: u64,
        ull_total_page_file: u64,
        ull_avail_page_file: u64,
        ull_total_virtual: u64,
        ull_avail_virtual: u64,
        ull_avail_extended_virtual: u64,
    }

    #[repr(C)]
    struct ProcessMemoryCounters {
        cb: u32,
        page_fault_count: u32,
        peak_working_set_size: usize,
        working_set_size: usize,
        quota_peak_paged_pool_usage: usize,
        quota_paged_pool_usage: usize,
        quota_peak_non_paged_pool_usage: usize,
        quota_non_paged_pool_usage: usize,
        pagefile_usage: usize,
        peak_pagefile_usage: usize,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GlobalMemoryStatusEx(lp_buffer: *mut MemoryStatusEx) -> i32;
        fn GetCurrentProcess() -> *mut c_void;
        fn K32GetProcessMemoryInfo(
            process: *mut c_void,
            ppsmem_counters: *mut ProcessMemoryCounters,
            cb: u32,
        ) -> i32;
    }

    pub fn query() -> (u64, u64, u64) {
        let mut total = 0u64;
        let mut avail = 0u64;
        let mut rss = 0u64;
        unsafe {
            let mut ms: MemoryStatusEx = std::mem::zeroed();
            ms.dw_length = std::mem::size_of::<MemoryStatusEx>() as u32;
            if GlobalMemoryStatusEx(&mut ms) != 0 {
                total = ms.ull_total_phys;
                avail = ms.ull_avail_phys;
            }
            let mut pmc: ProcessMemoryCounters = std::mem::zeroed();
            pmc.cb = std::mem::size_of::<ProcessMemoryCounters>() as u32;
            if K32GetProcessMemoryInfo(GetCurrentProcess(), &mut pmc, pmc.cb) != 0 {
                rss = pmc.working_set_size as u64;
            }
        }
        (total, avail, rss)
    }
}

#[cfg(not(windows))]
mod platform_mem {
    pub fn query() -> (u64, u64, u64) {
        let mut total = 0u64;
        let mut avail = 0u64;
        if let Ok(info) = std::fs::read_to_string("/proc/meminfo") {
            for line in info.lines() {
                if let Some(rest) = line.strip_prefix("MemTotal:") {
                    if let Some(kb) = rest
                        .split_whitespace()
                        .next()
                        .and_then(|v| v.parse::<u64>().ok())
                    {
                        total = kb * 1024;
                    }
                } else if let Some(rest) = line.strip_prefix("MemAvailable:") {
                    if let Some(kb) = rest
                        .split_whitespace()
                        .next()
                        .and_then(|v| v.parse::<u64>().ok())
                    {
                        avail = kb * 1024;
                    }
                }
            }
        }
        (total, avail, 0)
    }
}

pub fn observe_resources() -> WorkerResourceSnapshot {
    let cpu_count = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(1);
    let (total_memory_bytes, available_memory_bytes, worker_rss_bytes) = platform_mem::query();
    WorkerResourceSnapshot {
        source: "native_worker",
        platform: std::env::consts::OS,
        arch: std::env::consts::ARCH,
        cpu_count,
        total_memory_bytes,
        available_memory_bytes,
        worker_rss_bytes,
    }
}
