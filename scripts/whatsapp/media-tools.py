"""
media-tools.py
Conversões de mídia para o bot do WhatsApp (scripts/whatsapp/media.js):
  transcribe <arquivo>        -> texto falado (faster-whisper, português)
  doc <arquivo>               -> texto de PDF / DOCX / XLSX / PPTX
Saída sempre em stdout (UTF-8). Erros vão para stderr com código 1.
"""
import os
import sys

LIMIT = 60000


def load_audio(path):
    """Áudio em 16 kHz mono via ffmpeg (não depende da versão do PyAV instalada)."""
    import subprocess
    import numpy as np
    raw = subprocess.run(
        ["ffmpeg", "-nostdin", "-loglevel", "error", "-i", path, "-f", "f32le", "-ac", "1", "-ar", "16000", "-"],
        check=True, capture_output=True,
    ).stdout
    return np.frombuffer(raw, dtype=np.float32)


def transcribe(path):
    from faster_whisper import WhisperModel
    model = WhisperModel(os.environ.get("MT_WA_WHISPER_MODEL", "small"), device="cpu", compute_type="int8")
    audio = load_audio(path)
    if not len(audio):
        return ""
    segments, _ = model.transcribe(audio, language=os.environ.get("MT_WA_WHISPER_LANG", "pt"), vad_filter=True)
    return " ".join(s.text.strip() for s in segments).strip()


def doc(path):
    ext = os.path.splitext(path)[1].lower()
    if ext == ".pdf":
        from pypdf import PdfReader
        reader = PdfReader(path)
        out = []
        for i, page in enumerate(reader.pages, 1):
            out.append(f"--- página {i} ---\n{(page.extract_text() or '').strip()}")
        return "\n".join(out)
    if ext == ".docx":
        import docx
        d = docx.Document(path)
        lines = [p.text for p in d.paragraphs]
        for t in d.tables:
            for row in t.rows:
                lines.append(" | ".join(c.text.strip() for c in row.cells))
        return "\n".join(lines)
    if ext in (".xlsx", ".xlsm"):
        import openpyxl
        wb = openpyxl.load_workbook(path, read_only=True, data_only=True)
        out = []
        for ws in wb.worksheets:
            out.append(f"--- planilha {ws.title} ---")
            for row in ws.iter_rows(values_only=True):
                if any(v is not None for v in row):
                    out.append(" | ".join("" if v is None else str(v) for v in row))
        return "\n".join(out)
    if ext == ".pptx":
        from pptx import Presentation
        out = []
        for i, slide in enumerate(Presentation(path).slides, 1):
            out.append(f"--- slide {i} ---")
            for shape in slide.shapes:
                if shape.has_text_frame:
                    out.append(shape.text_frame.text)
        return "\n".join(out)
    raise ValueError(f"formato sem conversor: {ext}")


def main():
    if len(sys.argv) != 3:
        print("uso: media-tools.py transcribe|doc <arquivo>", file=sys.stderr)
        sys.exit(2)
    cmd, path = sys.argv[1], sys.argv[2]
    try:
        text = transcribe(path) if cmd == "transcribe" else doc(path)
    except Exception as e:  # noqa: BLE001 - a mensagem vai para o usuário
        print(f"{type(e).__name__}: {e}", file=sys.stderr)
        sys.exit(1)
    sys.stdout.write(text[:LIMIT])


if __name__ == "__main__":
    main()
