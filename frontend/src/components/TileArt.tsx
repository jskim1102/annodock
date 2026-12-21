import type { ReactNode } from "react";

export type TileArtName = "folder" | "clock" | "ok" | "archive";

// Summary tile drawings from deep-i v3 (specs/design/deep-i-v3/render.cjs illustration()).
const drawings: Record<TileArtName, ReactNode> = {
  folder: <><path d="M6 43V14a4 4 0 0 1 4-4h14l6 6h16a4 4 0 0 1 4 4v9" /><path className="tile-art-fill" d="M8 44 12 26a3 3 0 0 1 3-2h36l-5 20a3 3 0 0 1-3 2H10z" /><path className="tile-art-accent" d="M16 31h14" /></>,
  clock: <><circle cx="28" cy="28" r="20" /><path className="tile-art-fill tile-art-accent" d="M28 8a20 20 0 0 1 20 20H28z" /><path d="M28 15v13l-8 6" /><circle className="tile-art-dot" cx="28" cy="28" r="2" /></>,
  ok: <><path d="M39 11a20 20 0 1 0 9 16" /><circle className="tile-art-fill" cx="28" cy="28" r="14" stroke="none" /><path className="tile-art-accent" d="m19 27 9 9 21-23" strokeWidth={3} /></>,
  archive: <><rect x="7" y="11" width="42" height="10" rx="2" /><path className="tile-art-fill" d="M11 21v21a3 3 0 0 0 3 3h28a3 3 0 0 0 3-3V21Z" /><path className="tile-art-accent" d="M22 28h12" strokeWidth={3} /></>,
};

export function TileArt({ name }: { name: TileArtName }) {
  return (
    <svg className="tile-art" width="55" height="55" viewBox="0 0 56 56" fill="none" strokeWidth={2.25}
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {drawings[name]}
    </svg>
  );
}
