use std::fmt;

const MAX_PRINT_JOB_BYTES: usize = 64 * 1024;
const MAX_PRINTER_NAME_LEN: usize = 220;

/// Error returned to the frontend. Messages are intentionally generic and never
/// include filesystem paths, stack traces or raw OS buffers.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PrintError {
    EmptyPayload,
    PayloadTooLarge,
    InvalidPrinterName,
    PrinterNotConfigured,
    #[cfg_attr(any(windows, unix), allow(dead_code))]
    UnsupportedPlatform,
    #[cfg_attr(not(unix), allow(dead_code))]
    DeviceRejected,
    Spooler(String),
}

impl fmt::Display for PrintError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::EmptyPayload => f.write_str("El trabajo de impresion esta vacio"),
            Self::PayloadTooLarge => f.write_str("El trabajo de impresion excede el limite permitido"),
            Self::InvalidPrinterName => f.write_str("El nombre de la impresora no es valido"),
            Self::PrinterNotConfigured => f.write_str("No hay una impresora configurada"),
            Self::UnsupportedPlatform => {
                f.write_str("La impresion ESC/POS nativa no esta disponible en esta plataforma")
            }
            Self::DeviceRejected => f.write_str("El dispositivo de impresora configurado no es valido"),
            Self::Spooler(reason) => write!(f, "{reason}"),
        }
    }
}

impl std::error::Error for PrintError {}

impl serde::Serialize for PrintError {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        serializer.serialize_str(&self.to_string())
    }
}

/// Validates the untrusted IPC payload before it reaches the OS spooler/device.
fn validate_job(printer_name: Option<&str>, data: &[u8]) -> Result<String, PrintError> {
    if data.is_empty() {
        return Err(PrintError::EmptyPayload);
    }
    if data.len() > MAX_PRINT_JOB_BYTES {
        return Err(PrintError::PayloadTooLarge);
    }
    let raw = printer_name.unwrap_or_default();
    // Reject control characters before trimming so values like "POS-58\n"
    // cannot smuggle line breaks into spooler or device APIs.
    if raw.chars().any(char::is_control) {
        return Err(PrintError::InvalidPrinterName);
    }
    let name = raw.trim();
    if name.is_empty() {
        return Err(PrintError::PrinterNotConfigured);
    }
    if name.len() > MAX_PRINTER_NAME_LEN {
        return Err(PrintError::InvalidPrinterName);
    }
    Ok(name.to_owned())
}

/// Sends RAW ESC/POS bytes to a printer. `printer_name` is the OS spooler name
/// on Windows or a character device under `/dev/` on Unix.
#[tauri::command]
pub async fn print_escpos(printer_name: Option<String>, data: Vec<u8>) -> Result<(), PrintError> {
    let name = validate_job(printer_name.as_deref(), &data)?;
    write_raw(&name, &data)
}

#[cfg(windows)]
fn write_raw(printer_name: &str, data: &[u8]) -> Result<(), PrintError> {
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::Foundation::GetLastError;
    use windows_sys::Win32::Graphics::Printing::{
        ClosePrinter, EndDocPrinter, EndPagePrinter, OpenPrinterW, StartDocPrinterW,
        StartPagePrinter, WritePrinter, DOC_INFO_1W, PRINTER_HANDLE,
    };

    let render_error = |code: u32| {
        PrintError::Spooler(format!(
            "No se pudo enviar el trabajo a la impresora (codigo {code})"
        ))
    };

    let wide_printer: Vec<u16> = printer_name
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();
    let mut job_name: Vec<u16> = "UrbanTi Ticket".encode_utf16().chain(std::iter::once(0)).collect();
    let mut datatype: Vec<u16> = "RAW".encode_utf16().chain(std::iter::once(0)).collect();

    let mut printer = PRINTER_HANDLE { Value: null_mut() };
    // SAFETY: `wide_printer` is NUL-terminated and outlives the call; the
    // printer handle is closed on every path below.
    let opened = unsafe { OpenPrinterW(wide_printer.as_ptr(), &mut printer, null()) };
    if opened == 0 {
        return Err(render_error(unsafe { GetLastError() }));
    }

    let doc_info = DOC_INFO_1W {
        pDocName: job_name.as_mut_ptr(),
        pOutputFile: null_mut(),
        pDatatype: datatype.as_mut_ptr(),
    };

    // SAFETY: `printer` is a valid handle from OpenPrinterW and `doc_info`
    // remains alive for the duration of the spooler calls.
    unsafe {
        if StartDocPrinterW(printer, 1, &doc_info) == 0 {
            let code = GetLastError();
            ClosePrinter(printer);
            return Err(render_error(code));
        }
        if StartPagePrinter(printer) == 0 {
            let code = GetLastError();
            EndDocPrinter(printer);
            ClosePrinter(printer);
            return Err(render_error(code));
        }

        let mut written: u32 = 0;
        let byte_len = u32::try_from(data.len()).map_err(|_| PrintError::PayloadTooLarge)?;
        let wrote = WritePrinter(
            printer,
            data.as_ptr().cast::<core::ffi::c_void>(),
            byte_len,
            &mut written,
        );
        let code = GetLastError();

        EndPagePrinter(printer);
        EndDocPrinter(printer);
        ClosePrinter(printer);

        if wrote == 0 || written != byte_len {
            return Err(render_error(code));
        }
    }

    Ok(())
}

#[cfg(unix)]
fn write_raw(printer_name: &str, data: &[u8]) -> Result<(), PrintError> {
    use std::fs::OpenOptions;
    use std::io::Write;
    use std::os::unix::fs::FileTypeExt;

    // Only character devices directly under /dev/ are accepted so a malformed
    // or malicious IPC payload can never overwrite regular files.
    let relative = printer_name
        .strip_prefix("/dev/")
        .ok_or(PrintError::DeviceRejected)?;
    let valid_chars = relative
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '/' | '_' | '-' | '.'));
    if relative.is_empty() || relative.contains("..") || relative.starts_with('/') || !valid_chars {
        return Err(PrintError::DeviceRejected);
    }

    let metadata = std::fs::metadata(printer_name).map_err(|_| PrintError::DeviceRejected)?;
    if !metadata.file_type().is_char_device() {
        return Err(PrintError::DeviceRejected);
    }

    let mut device = OpenOptions::new()
        .write(true)
        .open(printer_name)
        .map_err(|_| PrintError::DeviceRejected)?;
    device
        .write_all(data)
        .map_err(|_| PrintError::Spooler("No se pudo escribir en la impresora".to_owned()))?;
    device
        .flush()
        .map_err(|_| PrintError::Spooler("No se pudo vaciar el buffer de impresion".to_owned()))?;
    Ok(())
}

#[cfg(not(any(windows, unix)))]
fn write_raw(_printer_name: &str, _data: &[u8]) -> Result<(), PrintError> {
    Err(PrintError::UnsupportedPlatform)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_empty_payloads() {
        assert_eq!(validate_job(Some("POS-58"), &[]), Err(PrintError::EmptyPayload));
    }

    #[test]
    fn rejects_oversized_payloads() {
        let data = vec![0u8; MAX_PRINT_JOB_BYTES + 1];
        assert_eq!(
            validate_job(Some("POS-58"), &data),
            Err(PrintError::PayloadTooLarge)
        );
    }

    #[test]
    fn rejects_missing_printer_name() {
        assert_eq!(validate_job(None, &[1, 2, 3]), Err(PrintError::PrinterNotConfigured));
        assert_eq!(
            validate_job(Some("   "), &[1, 2, 3]),
            Err(PrintError::PrinterNotConfigured)
        );
    }

    #[test]
    fn rejects_control_characters_and_long_names() {
        assert_eq!(
            validate_job(Some("POS-58\n"), &[1, 2, 3]),
            Err(PrintError::InvalidPrinterName)
        );
        let long_name = "A".repeat(MAX_PRINTER_NAME_LEN + 1);
        assert_eq!(
            validate_job(Some(&long_name), &[1, 2, 3]),
            Err(PrintError::InvalidPrinterName)
        );
    }

    #[test]
    fn accepts_a_valid_job() {
        assert_eq!(
            validate_job(Some("  POS-58 Thermal  "), &[0x1b, 0x40]),
            Ok("POS-58 Thermal".to_owned())
        );
    }

    #[cfg(unix)]
    #[test]
    fn unix_rejects_paths_outside_dev() {
        assert!(matches!(
            write_raw("/etc/passwd", &[1]),
            Err(PrintError::DeviceRejected)
        ));
        assert!(matches!(
            write_raw("/dev/../etc/passwd", &[1]),
            Err(PrintError::DeviceRejected)
        ));
    }
}
