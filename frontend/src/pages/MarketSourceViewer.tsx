import { useCallback, useEffect, useRef, useState } from "react";

import {
  getSourcePreview, getSourcePreviewImage, sourcePreviewUrl,
  type SourcePreview, type SourcePreviewImage,
} from "../api/client";
import { Brand } from "../components/AppShell";
import { prepareAuthenticatedImage, type DecodedImage } from "../components/AuthenticatedImage";
import { BboxCanvas, type EditorClass } from "../components/BboxCanvas";
import { Icon } from "../components/Icon";
import { ThemeToggle } from "../components/ThemeToggle";
import { ThumbStrip } from "../components/ThumbStrip";
import { appHref, followAppLink } from "../navigation";
import { CLASS_COLOR_PRESETS } from "../utils/classColors";
import { toEditorBox } from "./Viewer";

const labelStates = { labeled: "원본 라벨", unlabeled: "라벨 없음", empty: "빈 라벨", invalid: "라벨을 읽을 수 없습니다" };

function PreviewMessage({ text, retry }: { text: string; retry?: () => void }) {
  return <div className="viewer-body"><section className="viewer-stage nas-preview-message" role={retry ? "alert" : "status"}>
    <p>{text}</p>{retry && <button className="btn btn-secondary btn-sm" type="button" onClick={retry}>다시 불러오기</button>}
  </section></div>;
}

function previewFrame(position: number, media: DecodedImage, image: SourcePreviewImage, catalog: Map<string, number>) {
  for (const shape of image.shapes) {
    if (!catalog.has(shape.name)) catalog.set(shape.name, catalog.size);
  }
  const classes = new Map<number, EditorClass>();
  const boxes = image.shapes.map((shape, i) => {
    const id = catalog.get(shape.name)!;
    const row = classes.get(id) ?? { id, sourceId: shape.source_id, name: shape.name, count: 0, color: CLASS_COLOR_PRESETS[id % CLASS_COLOR_PRESETS.length].value };
    row.count++;
    classes.set(id, row);
    return toEditorBox({ ...shape, id: i + 1, class_id: id }, image.width, image.height);
  });
  return { position, media, image, boxes, classes: Array.from(classes.values()) };
}

function SourceImage({ path, snapshot, position, catalog, navigate, retry }: {
  path: string; snapshot: string; position: number; catalog: Map<string, number>;
  navigate: (offset: -1 | 1) => void; retry: () => void;
}) {
  const [frame, setFrame] = useState<ReturnType<typeof previewFrame> | null>(null);
  const [error, setError] = useState("");
  const visible = useRef<DecodedImage | null>(null);
  useEffect(() => () => { visible.current?.release(); }, []);
  useEffect(() => {
    setError("");
    if (frame?.position === position) return;
    const controller = new AbortController();
    const { signal } = controller;
    let pending: DecodedImage | undefined;
    const load = async () => {
      try {
        const [image, media] = await Promise.all([
          getSourcePreviewImage(path, snapshot, position, signal),
          prepareAuthenticatedImage(sourcePreviewUrl(path, snapshot, position, "image"), signal).then(value => {
            if (signal.aborted) value.release();
            else pending = value;
            return value;
          }),
        ]);
        if (signal.aborted) return;
        const next = previewFrame(position, media, image, catalog);
        visible.current?.release();
        visible.current = media;
        pending = undefined;
        setFrame(next);
      } catch (reason) {
        if (signal.aborted) return;
        controller.abort();
        setError(reason instanceof Error ? reason.message : "이미지와 라벨을 불러오지 못했습니다.");
      } finally {
        pending?.release();
        pending = undefined;
      }
    };
    void load();
    return () => {
      controller.abort();
      pending?.release();
      pending = undefined;
    };
  }, [path, snapshot, position, catalog, frame?.position]);
  if (error) return <PreviewMessage text={error} retry={retry} />;
  if (!frame) return <PreviewMessage text="이미지를 불러오는 중…" />;

  const { image, media, boxes, classes } = frame;
  return <>
    <BboxCanvas key={frame.position} inspection readOnly canManageClasses={false} labelType={null}
      imageSrc={media.image.src} decodedImage={media.image} imageAlt={image.path}
      imageWidth={image.width} imageHeight={image.height}
      boxes={boxes} classes={classes} onNavigate={navigate}
      statusBadge={<span className={`tag tag-${image.state === "invalid" ? "warn" : boxes.length ? "ok" : "neutral"}`}><span className="dot" />{labelStates[image.state]}</span>}
      imageInspector={<div className="nas-preview-file">
        <strong className="code-text">{image.path.split("/").at(-1)}</strong>
        <span>{[path, ...image.path.split("/").slice(0, -1)].join(" / ")}</span>
        <span>{image.width.toLocaleString()} × {image.height.toLocaleString()} · {labelStates[image.state]}</span>
      </div>}
    />
    {frame.position !== position && <div className="viewer-load-notice is-pending" role="status">
      {position + 1}번 이미지 불러오는 중…
    </div>}
  </>;
}

export function MarketSourceViewer({ path }: { path: string }) {
  const [preview, setPreview] = useState<SourcePreview | null>(null);
  const [position, setPosition] = useState(0);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const catalog = useRef(new Map<string, number>());
  const retry = () => { setPreview(null); setPosition(0); setError(""); setRevision(v => v + 1); };
  useEffect(() => {
    const controller = new AbortController();
    void getSourcePreview(path, controller.signal).then(result => {
      if (!controller.signal.aborted) setPreview(result);
    }).catch(reason => {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : "폴더를 읽을 수 없습니다.");
    });
    return () => controller.abort();
  }, [path, revision]);
  const total = preview?.total ?? 0;
  const navigate = useCallback((offset: -1 | 1) => {
    setPosition(current => Math.max(0, Math.min(current + offset, total - 1)));
  }, [total]);
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey ||
          (event.target instanceof Element && event.target.closest("input, textarea, select, [contenteditable=true]"))) return;
      if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
        event.preventDefault();
        navigate(event.key === "ArrowRight" ? 1 : -1);
      }
    };
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  }, [navigate]);

  const home = appHref("/admin/market");
  return <main className="viewer-screen nas-preview" aria-label="데이터 확인">
    <header className="viewer-header">
      <a className="viewer-brand" href={home} onClick={followAppLink} aria-label="마켓 관리로 돌아가기"><Brand /></a>
      <div className="breadcrumbs"><a href={home} onClick={followAppLink}>마켓 관리</a><span aria-hidden="true">›</span><strong title={path}>{path.split("/").at(-1)}</strong></div>
      <div className="viewer-filters">{preview && <span className="tag tag-accent">전체 {total.toLocaleString("ko-KR")}장</span>}</div>
      <ThemeToggle />
      <button className="btn btn-primary" type="button" disabled={position + 1 >= total} onClick={() => navigate(1)}>다음 이미지 <Icon name="chevron-right" size={15} /></button>
    </header>
    {error ? <PreviewMessage text={error} retry={retry} /> : !preview ? <PreviewMessage text="NAS 이미지 목록을 불러오는 중…" />
     : !total ? <PreviewMessage text="이 폴더에 확인할 이미지가 없습니다." />
     : <SourceImage key={preview.snapshot} path={path} snapshot={preview.snapshot} position={position}
         catalog={catalog.current} navigate={navigate} retry={retry} />}
    {preview && total > 0 && <ThumbStrip total={total} currentIndex={position} onSelect={setPosition} onNavigate={navigate}
      thumbnailAt={i => sourcePreviewUrl(path, preview.snapshot, i, "thumb")} />}
  </main>;
}
