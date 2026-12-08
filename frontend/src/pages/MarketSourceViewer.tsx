import { useCallback, useEffect, useRef, useState } from "react";

import {
  getSourcePreview, getSourcePreviewImage, sourcePreviewUrl,
  type SourcePreview, type SourcePreviewImage,
} from "../api/client";
import { Brand } from "../components/AppShell";
import { useAuthenticatedObjectUrl } from "../components/AuthenticatedImage";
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

function SourceImage({ path, snapshot, position, catalog, navigate, retry }: {
  path: string; snapshot: string; position: number; catalog: Map<string, number>;
  navigate: (offset: -1 | 1) => void; retry: () => void;
}) {
  const resource = useAuthenticatedObjectUrl(sourcePreviewUrl(path, snapshot, position, "image"));
  const [image, setImage] = useState<SourcePreviewImage | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    void getSourcePreviewImage(path, snapshot, position, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      for (const shape of result.shapes) {
        if (!catalog.has(shape.name)) catalog.set(shape.name, catalog.size);
      }
      setImage(result);
    }).catch(reason => {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : "라벨을 불러오지 못했습니다.");
    });
    return () => controller.abort();
  }, [path, snapshot, position, catalog]);
  if (error || resource.error) return <PreviewMessage text={error || resource.error!} retry={retry} />;
  if (!image || !resource.url) return <PreviewMessage text="이미지를 불러오는 중…" />;

  const classes = new Map<number, EditorClass>();
  const boxes = image.shapes.map((shape, i) => {
    const id = catalog.get(shape.name)!;
    const row = classes.get(id) ?? { id, sourceId: shape.source_id, name: shape.name, count: 0, color: CLASS_COLOR_PRESETS[id % CLASS_COLOR_PRESETS.length].value };
    row.count++;
    classes.set(id, row);
    return toEditorBox({ ...shape, id: i + 1, class_id: id }, image.width, image.height);
  });
  return <BboxCanvas inspection readOnly canManageClasses={false} labelType={null}
    imageSrc={resource.url} imageAlt={image.path} imageWidth={image.width} imageHeight={image.height}
    boxes={boxes} classes={Array.from(classes.values())} onNavigate={navigate}
    statusBadge={<span className={`tag tag-${image.state === "invalid" ? "warn" : boxes.length ? "ok" : "neutral"}`}>{labelStates[image.state]}</span>}
    imageInspector={<section><h2>이 이미지</h2><p className="nas-preview-filename">{image.path}</p>
      <p className="hint">{image.width} × {image.height} · {labelStates[image.state]}</p></section>}
  />;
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
      <div className="breadcrumbs"><a href={home} onClick={followAppLink}>마켓 관리</a><span>/</span><strong title={path}>{path.split("/").at(-1)}</strong></div>
      <div className="viewer-filters">{preview && <span className="chip">전체 {total.toLocaleString("ko-KR")}장</span>}</div>
      <ThemeToggle />
      <button className="btn btn-primary" type="button" disabled={position + 1 >= total} onClick={() => navigate(1)}>다음 이미지 <Icon name="chevron-right" size={15} /></button>
    </header>
    {error ? <PreviewMessage text={error} retry={retry} /> : !preview ? <PreviewMessage text="NAS 이미지 목록을 불러오는 중…" />
     : !total ? <PreviewMessage text="이 폴더에 확인할 이미지가 없습니다." />
     : <SourceImage key={`${preview.snapshot}:${position}`} path={path} snapshot={preview.snapshot} position={position}
         catalog={catalog.current} navigate={navigate} retry={retry} />}
    {preview && total > 0 && <ThumbStrip total={total} currentIndex={position} onSelect={setPosition} onNavigate={navigate}
      thumbnailAt={i => sourcePreviewUrl(path, preview.snapshot, i, "thumb")} />}
  </main>;
}
