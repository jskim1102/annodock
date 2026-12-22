const colors = ["#8792a3", "#ff8787", "#6ee7aa", "#f6cf76", "#82b4ff", "#d9a5ff", "#68d5da", "#f3f4f6"];

interface TerminalSpan {
  text: string;
  color?: string;
  bold: boolean;
}

// Ultralytics rewrites the current progress bar with CR + erase-line and uses SGR for headings.
export function terminalRows(output: string) {
  let color: string | undefined;
  let bold = false;
  return output.split("\n").slice(-200).map(raw => {
    const line = raw.replace(/\r$/, "");
    const frame = line.slice(line.lastIndexOf("\r") + 1);
    const spans: TerminalSpan[] = [];
    let start = 0;
    const emit = (text: string) => {
      if (text) spans.push({ text, color, bold });
    };
    for (const match of frame.matchAll(/\x1b\[([0-?]*)[ -/]*([@-~]?)|\x1b$/g)) {
      emit(frame.slice(start, match.index));
      start = match.index! + match[0].length;
      if (match[2] === "K" && match[1] === "2") spans.length = 0;
      if (match[2] !== "m") continue;
      for (const code of match[1].split(";").map(Number)) {
        if (code === 0 || code === 22) bold = false;
        if (code === 0 || code === 39) color = undefined;
        if (code === 1) bold = true;
        if (code >= 30 && code <= 37) color = colors[code - 30];
        if (code >= 90 && code <= 97) color = colors[code - 90];
      }
    }
    emit(frame.slice(start));
    return { spans, text: spans.map(span => span.text).join("") };
  });
}
