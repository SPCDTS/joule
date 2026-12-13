// 只在测试镜像的挂载阶段由 Joule 打开文件。记录固定阶段名和单调时钟耗时。
struct JouleSpan(&'static str, std::time::Instant);

impl JouleSpan {
    fn start(name: &'static str) -> Self {
        Self(name, std::time::Instant::now())
    }
}

impl Drop for JouleSpan {
    fn drop(&mut self) {
        use std::io::Write;
        let micros = self.1.elapsed().as_micros();
        if let Ok(mut file) = std::fs::OpenOptions::new()
            .append(true)
            .open("/run/joule-layerfs-timing")
        {
            let _ = file.write_all(format!("{} {}\n", self.0, micros).as_bytes());
        }
    }
}
