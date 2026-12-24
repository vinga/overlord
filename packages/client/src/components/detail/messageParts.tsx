import React, { useEffect, useState, useRef } from 'react';
import styles from '../DetailPanel.module.css';
import { renderMarkdown } from './markdown';
import { harnessLabel } from '../../lib/harnessText';
import { longTextLabel, longTextSize } from '../../lib/longText';

/** Renders user message content, replacing @<path> image references with clickable thumbnails */
export function UserMessageContent({ content, styles, expandedImages, onToggleImage }: {
  content: string;
  styles: Record<string, string>;
  expandedImages: Set<number>;
  onToggleImage: (idx: number) => void;
}) {
  // Split content on @<path-to-overlord-paste-image> patterns
  const imagePattern = /@((?:[A-Za-z]:\\|\/)[^\s]+overlord-paste-[^\s]+\.(?:png|jpg|jpeg))/gi;
  const parts: Array<{ type: 'text'; value: string } | { type: 'image'; path: string; idx: number }> = [];
  let last = 0;
  let match: RegExpExecArray | null;
  let imgIdx = 0;
  while ((match = imagePattern.exec(content)) !== null) {
    if (match.index > last) parts.push({ type: 'text', value: content.slice(last, match.index) });
    parts.push({ type: 'image', path: match[1], idx: imgIdx++ });
    last = match.index + match[0].length;
  }
  if (last < content.length) parts.push({ type: 'text', value: content.slice(last) });

  // If no images found, fall back to regular markdown
  if (parts.length === 1 && parts[0].type === 'text') {
    return <div className={styles.markdownContent} dangerouslySetInnerHTML={{ __html: renderMarkdown(content.trimEnd()) }} />;
  }

  return (
    <div className={styles.markdownContent}>
      {parts.map((p, i) => {
        if (p.type === 'text') {
          return <span key={i} dangerouslySetInnerHTML={{ __html: renderMarkdown(p.value.trimEnd()) }} />;
        }
        const isExpanded = expandedImages.has(p.idx);
        const src = `/api/paste-image?path=${encodeURIComponent(p.path)}`;
        return (
          <span key={i} className={styles.inlineImageBlock}>
            <code className={styles.inlineImagePath} title="Click to copy path" onClick={() => { navigator.clipboard.writeText(p.path); }}>@{p.path}</code>
            <button
              className={styles.inlineImageToggle}
              onClick={() => onToggleImage(p.idx)}
              title={isExpanded ? 'Hide image' : 'Show image'}
            >
              {isExpanded ? '▾ hide' : '▸ preview'}
            </button>
            {isExpanded && (
              <img src={src} alt="pasted" className={styles.inlineImage} />
            )}
          </span>
        );
      })}
    </div>
  );
}

/** Scrollable container that only captures wheel events after being clicked */
export function ScrollOnClick({ className, children }: { className: string; children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState(false);
  const activeRef = useRef(false);

  useEffect(() => { activeRef.current = active; }, [active]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const handler = (e: WheelEvent) => {
      if (!activeRef.current) {
        e.preventDefault();
        let parent = el.parentElement;
        while (parent) {
          const ov = getComputedStyle(parent).overflowY;
          if (ov === 'auto' || ov === 'scroll') { parent.scrollBy({ top: e.deltaY }); break; }
          parent = parent.parentElement;
        }
      }
    };
    el.addEventListener('wheel', handler, { passive: false });
    return () => el.removeEventListener('wheel', handler);
  }, []);

  useEffect(() => {
    if (!active) return;
    const out = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setActive(false);
    };
    document.addEventListener('mousedown', out);
    return () => document.removeEventListener('mousedown', out);
  }, [active]);

  return (
    <div
      ref={ref}
      className={className}
      onClick={() => setActive(true)}
      style={active ? { outline: '1px solid rgba(212,175,55,0.35)', outlineOffset: '-1px' } : { cursor: 'text' }}
    >
      {children}
    </div>
  );
}

/** A long message of yours: its first line and size, click to unfold the full
 *  text in the same small scroll box. Sits inside the normal message bubble. */
export function FoldedLongText({ content, children }: { content: string; children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className={`${styles.harnessToggle} ${styles.longTextToggle}`} aria-expanded={open} onClick={() => setOpen(o => !o)}>
        <span className={styles.harnessChevron} aria-hidden>{open ? '▾' : '▸'}</span>
        <span className={styles.longTextLabel}>{longTextLabel(content)}</span>
        <span className={styles.longTextSize}>{longTextSize(content)}</span>
      </button>
      {open && <ScrollOnClick className={styles.transcriptBubbleSkillDef}>{children}</ScrollOnClick>}
    </>
  );
}

/** A skill's instructions or a compaction summary: one line naming it, click
 *  to unfold the full text in a small scroll box. */
export function FoldedHarnessText({ content, children }: { content: string; children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div className={`${styles.transcriptBubble} ${styles.harnessBubble}`}>
      <button type="button" className={styles.harnessToggle} aria-expanded={open} onClick={() => setOpen(o => !o)}>
        <span className={styles.harnessChevron} aria-hidden>{open ? '▾' : '▸'}</span>
        {harnessLabel(content)}
      </button>
      {open && <ScrollOnClick className={styles.transcriptBubbleSkillDef}>{children}</ScrollOnClick>}
    </div>
  );
}
