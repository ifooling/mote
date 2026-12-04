import { useEffect, useMemo, useState } from "react";
import { extractPreviewUrls, type LinkMetadata } from "../../shared/link-preview";
import { useLinkPreviews, type LinkPreviewMode } from "../link-preview";
import { IconArrowUpRight, IconGlobe } from "./Icons";

interface LinkPreviewsProps {
  content: string;
  /** 隐私笔记或回收站等场景关闭预览 */
  enabled?: boolean;
  /** 公开页 / 分享页走只读缓存接口 */
  mode?: LinkPreviewMode;
  shareId?: string;
}

function hostOf(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.replace(/^www\./i, "");
  } catch {
    return rawUrl;
  }
}

function LinkPreviewCard({ item }: { item: LinkMetadata }) {
  const [imgBroken, setImgBroken] = useState(false);
  const [iconBroken, setIconBroken] = useState(false);

  useEffect(() => {
    setImgBroken(false);
  }, [item.image]);

  useEffect(() => {
    setIconBroken(false);
  }, [item.favicon]);

  const host = hostOf(item.url);
  const showSite =
    Boolean(item.siteName) && item.siteName!.toLowerCase() !== host.toLowerCase();
  const title = item.title || host;

  return (
    <a
      className={"link-preview" + (item.image && !imgBroken ? " has-thumb" : "")}
      href={item.url}
      target="_blank"
      rel="noopener noreferrer"
    >
      <div className="link-preview-body">
        <div className="link-preview-title">{title}</div>
        {item.description && <div className="link-preview-desc">{item.description}</div>}
        <div className="link-preview-meta">
          {item.favicon && !iconBroken ? (
            <img
              className="link-preview-favicon"
              src={item.favicon}
              alt=""
              loading="lazy"
              decoding="async"
              referrerPolicy="no-referrer"
              onError={() => setIconBroken(true)}
            />
          ) : (
            <IconGlobe size={12} className="link-preview-globe" />
          )}
          <span className="link-preview-host">
            {showSite ? `${item.siteName} · ${host}` : host}
          </span>
          <IconArrowUpRight size={11} className="link-preview-ext" />
        </div>
      </div>
      {item.image && !imgBroken && (
        <div className="link-preview-thumb">
          <img
            src={item.image}
            alt=""
            loading="lazy"
            decoding="async"
            referrerPolicy="no-referrer"
            onError={() => setImgBroken(true)}
          />
        </div>
      )}
    </a>
  );
}

/**
 * 渲染正文提取出的链接 OG 预览卡片列表：
 * 无可用元数据或抓取失败时直接返回 null，保留正文普通链接，无闪烁无报错。
 */
export function LinkPreviews({ content, enabled = true, mode = "auth", shareId }: LinkPreviewsProps) {
  const urls = useMemo(() => (enabled ? extractPreviewUrls(content) : []), [content, enabled]);
  const items = useLinkPreviews(urls, { mode, shareId });

  if (items.length === 0) return null;

  return (
    <div className="link-previews" aria-label="链接预览">
      {items.map((item) => (
        <LinkPreviewCard key={item.url} item={item} />
      ))}
    </div>
  );
}
