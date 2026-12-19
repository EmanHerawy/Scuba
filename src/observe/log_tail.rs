//! A request-scoped reader for one Docker Unix socket endpoint.
//! Keep HTTP framing, Docker framing, and retained records independently bounded.

use super::{LOG_BYTES, Log, Logs, RECORD_BYTES, log_record, valid_id};
use std::io;
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::UnixStream,
};

const TRANSPORT_BYTES: usize = 4096;
const HEADER_BYTES: usize = 8192;
const CHUNK_METADATA_BYTES: usize = 16384;
const MAX_RECORDS: usize = 160;
const LINE_BYTES: usize = RECORD_BYTES + 41;
type Socket = BufReader<UnixStream>;

fn malformed() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "invalid Docker log response")
}

fn incomplete() -> io::Error {
    io::Error::new(
        io::ErrorKind::UnexpectedEof,
        "incomplete Docker log response",
    )
}

pub(super) async fn read(socket: &str, id: &str, tty: Option<bool>) -> io::Result<Logs> {
    if !valid_id(id) {
        return Err(malformed());
    }
    let mut socket = UnixStream::connect(socket).await?;
    let request = format!(
        "GET /containers/{id}/logs?stdout=true&stderr=true&timestamps=true&tail=80 HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n"
    );
    socket.write_all(request.as_bytes()).await?;

    let mut body = Body::open(BufReader::with_capacity(TRANSPORT_BYTES, socket)).await?;
    let mut records = Vec::new();
    let mut lines = [Line::new("stdout"), Line::new("stderr")];
    let mut merged = Line::new("merged");
    let mut bytes = [0; TRANSPORT_BYTES];
    let mut first = [0];
    // Look at one body byte so a missing Config.Tty can use the same framing
    // discrimination as timestamped Docker output. Explicit TTY takes precedence.
    if body.read(&mut first).await? == 0 {
        return Ok(Logs {
            records,
            limited: false,
        });
    }
    let tty = tty.unwrap_or(first[0].is_ascii_digit());
    let mut limited = false;
    if tty {
        limited = merged.push(&first, &mut records);
        while !limited && body.remaining > 0 {
            let n = body.read(&mut bytes).await?;
            if n == 0 {
                break;
            }
            limited = merged.push(&bytes[..n], &mut records);
        }
        merged.finish(&mut records);
    } else {
        let mut header = [0; 8];
        header[0] = first[0];
        loop {
            if body.remaining < header.len() - 1 {
                limited = true;
                break;
            }
            body.read_exact(&mut header[1..]).await?;
            let index = match header[..4] {
                [1, 0, 0, 0] => 0,
                [2, 0, 0, 0] => 1,
                _ => return Err(malformed()),
            };
            let size = u32::from_be_bytes(header[4..].try_into().unwrap()) as usize;
            // Validate the frame before reading any of its payload into application buffers.
            if size > body.remaining {
                limited = true;
                break;
            }
            let mut left = size;
            while left > 0 {
                let want = left.min(bytes.len());
                let n = body.read(&mut bytes[..want]).await?;
                if n == 0 {
                    return Err(incomplete());
                }
                left -= n;
                if lines[index].push(&bytes[..n], &mut records) {
                    limited = true;
                    break;
                }
            }
            if !limited {
                lines[index].end_frame(&mut records);
                limited = records.len() == MAX_RECORDS;
            }
            if limited || body.remaining == 0 || body.read(&mut header[..1]).await? == 0 {
                break;
            }
        }
        for line in &lines {
            line.finish(&mut records);
        }
    }
    Ok(Logs {
        limited: limited
            || body.remaining == 0
            || records.len() >= 80
            || records.iter().any(|record| record.truncated),
        records,
    })
}

struct Line {
    stream: &'static str,
    bytes: [u8; LINE_BYTES],
    used: usize,
    oversized: bool,
    discard_continuation: bool,
}

impl Line {
    fn new(stream: &'static str) -> Self {
        Self {
            stream,
            bytes: [0; LINE_BYTES],
            used: 0,
            oversized: false,
            discard_continuation: false,
        }
    }

    fn withheld(&self, text: &str) -> Log {
        Log {
            stream: self.stream,
            source_at: None,
            text: text.into(),
            truncated: true,
        }
    }

    fn finish(&self, records: &mut Vec<Log>) {
        if records.len() < MAX_RECORDS && (self.used > 0 || self.oversized) {
            records.push(self.withheld(if self.oversized {
                "[oversized record withheld]"
            } else {
                "[partial record withheld]"
            }));
        }
    }

    fn end_frame(&mut self, records: &mut Vec<Log>) {
        if self.used > 0 || self.oversized {
            self.finish(records);
            self.used = 0;
            self.oversized = false;
            // A subsequent frame can insert a timestamp between a fragmented
            // sensitive key and value. Withhold through that stream's next newline.
            self.discard_continuation = true;
        }
    }

    fn push(&mut self, bytes: &[u8], records: &mut Vec<Log>) -> bool {
        for segment in bytes.split_inclusive(|b| *b == b'\n') {
            if self.discard_continuation {
                self.discard_continuation = !segment.ends_with(b"\n");
                continue;
            }
            if !self.oversized {
                if let Some(space) = self.bytes.get_mut(self.used..self.used + segment.len()) {
                    space.copy_from_slice(segment);
                    self.used += segment.len();
                } else {
                    self.oversized = true;
                }
            }
            if segment.ends_with(b"\n") {
                let record = if self.oversized {
                    self.withheld("[oversized record withheld]")
                } else {
                    log_record(&self.bytes[..self.used], self.stream)
                };
                records.push(record);
                self.used = 0;
                self.oversized = false;
                if records.len() == MAX_RECORDS {
                    return true;
                }
            }
        }
        false
    }
}

// Returns one CRLF-delimited control line within a shared budget. The socket
// may read ahead at most TRANSPORT_BYTES, independent of any declared length.
async fn line(socket: &mut Socket, budget: &mut usize) -> io::Result<Vec<u8>> {
    let mut line = Vec::new();
    loop {
        let bytes = socket.fill_buf().await?;
        if bytes.is_empty() {
            return Err(incomplete());
        }
        let newline = bytes.iter().position(|b| *b == b'\n');
        let len = newline.map_or(bytes.len(), |i| i + 1);
        *budget = budget.checked_sub(len).ok_or_else(malformed)?;
        line.extend_from_slice(&bytes[..len]);
        socket.consume(len);
        if newline.is_some() {
            line.truncate(line.strip_suffix(b"\r\n").ok_or_else(malformed)?.len());
            return Ok(line);
        }
    }
}

enum Framing {
    Close,
    Length(u64),
    Chunked { left: u64, end_chunk: bool },
    Done,
}

struct Body {
    socket: Socket,
    framing: Framing,
    remaining: usize,
    controls: usize,
}

impl Body {
    async fn open(mut socket: Socket) -> io::Result<Self> {
        let mut budget = HEADER_BYTES;
        let status = line(&mut socket, &mut budget).await?;
        let mut fields = status.splitn(3, |b| *b == b' ');
        if !matches!(fields.next(), Some(b"HTTP/1.0" | b"HTTP/1.1"))
            || fields.next() != Some(b"200")
        {
            return Err(malformed());
        }
        let mut length = None;
        let mut chunked = false;
        loop {
            let header = line(&mut socket, &mut budget).await?;
            if header.is_empty() {
                break;
            }
            let colon = header
                .iter()
                .position(|b| *b == b':')
                .ok_or_else(malformed)?;
            let (name, value) = (&header[..colon], &header[colon + 1..]);
            if name.is_empty() || !name.iter().all(|b| b.is_ascii_alphanumeric() || *b == b'-') {
                return Err(malformed());
            }
            let value = std::str::from_utf8(value)
                .map_err(|_| malformed())?
                .trim_ascii();
            if name.eq_ignore_ascii_case(b"content-length") {
                if length.is_some()
                    || value.is_empty()
                    || !value.bytes().all(|b| b.is_ascii_digit())
                {
                    return Err(malformed());
                }
                length = Some(value.parse().map_err(|_| malformed())?);
            } else if name.eq_ignore_ascii_case(b"transfer-encoding") {
                if chunked || !value.eq_ignore_ascii_case("chunked") {
                    return Err(malformed());
                }
                chunked = true;
            } else if name.eq_ignore_ascii_case(b"content-encoding")
                && !value.eq_ignore_ascii_case("identity")
            {
                return Err(malformed());
            }
        }
        let framing = match (chunked, length) {
            (true, Some(_)) => return Err(malformed()),
            (true, None) => Framing::Chunked {
                left: 0,
                end_chunk: false,
            },
            (false, Some(length)) => Framing::Length(length),
            (false, None) => Framing::Close,
        };
        Ok(Self {
            socket,
            framing,
            remaining: LOG_BYTES,
            controls: CHUNK_METADATA_BYTES,
        })
    }

    async fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        let max = buffer.len().min(self.remaining);
        if max == 0 {
            return Ok(0);
        }
        if let Framing::Chunked { left, end_chunk } = &mut self.framing
            && *left == 0
        {
            if *end_chunk && !line(&mut self.socket, &mut self.controls).await?.is_empty() {
                return Err(malformed());
            }
            let size = line(&mut self.socket, &mut self.controls).await?;
            let size = size.split(|b| *b == b';').next().unwrap();
            if size.is_empty() || !size.iter().all(u8::is_ascii_hexdigit) {
                return Err(malformed());
            }
            let size = std::str::from_utf8(size).map_err(|_| malformed())?;
            *left = u64::from_str_radix(size, 16).map_err(|_| malformed())?;
            if *left == 0 {
                while !line(&mut self.socket, &mut self.controls).await?.is_empty() {}
                self.framing = Framing::Done;
            } else {
                *end_chunk = true;
            }
        }
        let left = match &mut self.framing {
            Framing::Done => return Ok(0),
            Framing::Length(left) | Framing::Chunked { left, .. } => Some(left),
            Framing::Close => None,
        };
        let max = left.as_ref().map_or(max, |left| {
            max.min(usize::try_from(**left).unwrap_or(usize::MAX))
        });
        if max == 0 {
            return Ok(0);
        }
        let read = self.socket.read(&mut buffer[..max]).await?;
        if let Some(left) = left {
            if read == 0 {
                return Err(incomplete());
            }
            *left -= read as u64;
        }
        self.remaining -= read;
        Ok(read)
    }

    async fn read_exact(&mut self, mut buffer: &mut [u8]) -> io::Result<()> {
        while !buffer.is_empty() {
            let n = self.read(buffer).await?;
            if n == 0 {
                return Err(incomplete());
            }
            buffer = &mut buffer[n..];
        }
        Ok(())
    }
}
