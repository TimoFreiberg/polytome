use qrcode::{render::unicode, QrCode};

/// Renders a compact Unicode half-block QR code suitable for dark or light terminals.
pub fn render_terminal_qr(data: &str) -> Option<String> {
    let code = QrCode::new(data.as_bytes()).ok()?;
    Some(
        code.render::<unicode::Dense1x2>()
            .dark_color(unicode::Dense1x2::Light)
            .light_color(unicode::Dense1x2::Dark)
            .quiet_zone(true)
            .build(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renders_nonempty_qr() {
        let qr = render_terminal_qr("https://phone.test.ts.net:8443/pair?token=abc123").unwrap();
        assert!(qr.lines().count() > 8);
    }
}
