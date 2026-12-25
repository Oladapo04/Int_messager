import React, { useMemo, useState } from "react";
import { Download, Music } from "lucide-react";

function formatBytes(value) {
  const bytes = Number(value || 0);
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  const units = ["B", "KB", "MB", "GB"];
  let size = bytes;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  return `${size >= 10 || unit === 0 ? Math.round(size) : size.toFixed(1)} ${units[unit]}`;
}

function fileNameOf(item) {
  return item?.fileName || item?.originalName || item?.name || "Attachment";
}

function extensionOf(name) {
  const part = String(name || "").split(".").pop();
  return part && part !== name ? part.toUpperCase() : "FILE";
}

function detectKind(item) {
  const mime = String(item?.mimeType || item?.fileType || "").toLowerCase();
  const name = fileNameOf(item).toLowerCase();
  if (mime.startsWith("image/") || /\.(png|jpe?g|gif|webp|avif)$/i.test(name)) return "image";
  if (mime.startsWith("video/") || /\.(mp4|webm|mov|m4v)$/i.test(name)) return "video";
  if (mime.startsWith("audio/") || /\.(mp3|wav|m4a|aac|ogg|webm)$/i.test(name)) return "audio";
  return "file";
}

export default function AttachmentRenderer({ item, resolveMediaUrl = (value) => value }) {
  const [imageFailed, setImageFailed] = useState(false);
  const name = fileNameOf(item);
  const url = resolveMediaUrl(item?.fileUrl || item?.url || "");
  const kind = useMemo(() => detectKind(item), [item]);
  const size = formatBytes(item?.fileSize || item?.size);
  const meta = [extensionOf(name), size].filter(Boolean).join(" · ");

  if (!url) {
    return <div className="wa7-attachment-error">Attachment unavailable</div>;
  }

  if (kind === "image" && !imageFailed) {
    return (
      <figure className="wa7-media-card wa7-image-card">
        <a href={url} target="_blank" rel="noreferrer" className="wa7-media-link" aria-label={`Open ${name}`}>
          <img src={url} alt={name} loading="lazy" onError={() => setImageFailed(true)} />
        </a>
        <figcaption className="wa7-media-caption">
          <span className="wa7-media-name" title={name}>{name}</span>
          {size ? <span className="wa7-media-size">{size}</span> : null}
        </figcaption>
      </figure>
    );
  }

  if (kind === "video") {
    return (
      <figure className="wa7-media-card wa7-video-card">
        <video src={url} controls preload="metadata" playsInline />
        <figcaption className="wa7-media-caption">
          <span className="wa7-media-name" title={name}>{name}</span>
          {size ? <span className="wa7-media-size">{size}</span> : null}
        </figcaption>
      </figure>
    );
  }

  if (kind === "audio") {
    return (
      <div className="wa7-audio-card">
        <div className="wa7-file-icon audio" aria-hidden="true"><Music /></div>
        <div className="wa7-file-main">
          <div className="wa7-file-name" title={name}>{name}</div>
          <audio src={url} controls preload="metadata" />
        </div>
      </div>
    );
  }

  return (
    <article className="r-file" aria-label={`File: ${name}`}>
      <a className="r-file-link" href={url} target="_blank" rel="noreferrer" aria-label={`Open ${name}`}>
        <span className="r-file-kind" aria-hidden="true">{extensionOf(name).slice(0, 4)}</span>
        <span className="r-file-main">
          <span className="r-file-name" title={name}>{name}</span>
          <span className="r-file-meta">{meta}</span>
        </span>
      </a>
      <div className="r-file-actions">
        <a className="r-file-open" href={url} target="_blank" rel="noreferrer" tabIndex={-1} aria-hidden="true">Open</a>
        <a className="r-file-download" href={url} download={name} title="Download" aria-label={`Download ${name}`}><Download size={18} aria-hidden="true" /></a>
      </div>
    </article>
  );
}
