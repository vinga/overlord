import React, { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { diffWordsWithSpace } from 'diff';
import { diffSummary, parseUnifiedDiff, type UDiffFile, type UDiffHunk, type UDiffRow } from '../../lib/unifiedDiff';
import styles from './DiffView.module.css';

/** Rows shown before "Show all" — plain divs, a big diff costs on every open. */
export const DIFF_ROW_LIMIT = 400;

/** Word marks only for a clean one-line swap; on bigger hunks they are noise. */
function wordPair(hunk: UDiffHunk): Map<UDiffRow, React.ReactNode[]> | null {
  const dels = hunk.rows.filter(r => r.type === 'del');
  const adds = hunk.rows.filter(r => r.type === 'add');
  if (dels.length !== 1 || adds.length !== 1) return null;
  const del: React.ReactNode[] = [];
  const add: React.ReactNode[] = [];
  diffWordsWithSpace(dels[0].text, adds[0].text).forEach((p, i) => {
    if (p.added) add.push(<span key={i} className={styles.word}>{p.value}</span>);
    else if (p.removed) del.push(<span key={i} className={styles.word}>{p.value}</span>);
    else { del.push(p.value); add.push(p.value); }
  });
  return new Map([[dels[0], del], [adds[0], add]]);
}

function Row({ row, content, wide }: { row: UDiffRow; content?: React.ReactNode; wide?: boolean }) {
  if (row.type === 'note') return <div className={`${styles.row} ${styles.note}`}><span className={styles.text}>{row.text}</span></div>;
  const marker = row.type === 'add' ? '+' : row.type === 'del' ? '−' : ' ';
  return (
    <div className={`${styles.row} ${styles[row.type]}`}>
      {wide ? (
        <>
          <span className={styles.num}>{row.oldLine ?? ''}</span>
          <span className={styles.num}>{row.newLine ?? ''}</span>
        </>
      ) : (
        // The narrow column keeps one gutter: the line in the file as it is now (old for a deletion).
        <span className={styles.num}>{row.newLine ?? row.oldLine ?? ''}</span>
      )}
      <span className={styles.marker} aria-hidden="true">{marker}</span>
      <span className={styles.text}>{content ?? (row.text || ' ')}</span>
    </div>
  );
}

// A long path folds its folders, never the file name.
const dirOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/') + 1) : '');
const baseOf = (p: string) => p.slice(p.lastIndexOf('/') + 1);

function FileBlock({ file, budget, wide }: { file: UDiffFile; budget: number; wide?: boolean }) {
  const [open, setOpen] = useState(true);
  let left = budget;
  const label = file.path || '(diff)';
  return (
    <section className={styles.file}>
      <button type="button" className={styles.fileHead} onClick={() => setOpen(o => !o)} aria-expanded={open}>
        <span className={styles.chevron} aria-hidden="true">{open ? '▾' : '▸'}</span>
        <span className={styles.path} title={file.oldPath ? `${file.oldPath} → ${label}` : label}>
          {file.oldPath && <><span className={styles.dir}>{file.oldPath}</span> <span className={styles.arrow}>→</span> </>}
          <span className={styles.dir}>{dirOf(label)}</span><span className={styles.base}>{baseOf(label)}</span>
        </span>
        {file.status && file.status !== 'renamed' && <span className={styles.status}>{file.status}</span>}
        <span className={styles.counts}><span className={styles.plus}>+{file.added}</span> <span className={styles.minus}>−{file.removed}</span></span>
      </button>
      {open && file.hunks.map((h, i) => {
        if (left <= 0) return null;
        const rows = h.rows.slice(0, left);
        left -= rows.length;
        const pair = wordPair(h);
        return (
          <div key={i}>
            {h.header && <div className={styles.hunkHead}>{h.header}</div>}
            {rows.map((r, j) => <Row key={j} row={r} content={pair?.get(r)} wide={wide} />)}
          </div>
        );
      })}
    </section>
  );
}

function DiffBody({ files, all, wide }: { files: UDiffFile[]; all: boolean; wide?: boolean }) {
  let left = all ? Infinity : DIFF_ROW_LIMIT;
  return (
    <div className={`${styles.diff} ${wide ? styles.wide : ''}`}>
      {files.map((f, i) => {
        const budget = left;
        left -= f.hunks.reduce((n, h) => n + h.rows.length, 0);
        return budget > 0 ? <FileBlock key={`${f.path}:${i}`} file={f} budget={budget} wide={wide} /> : null;
      })}
    </div>
  );
}

export const DiffView = React.memo(function DiffView({ diff, title, variant }: { diff: string; title: string; variant: 'desktop' | 'mobile' }) {
  const files = useMemo(() => parseUnifiedDiff(diff), [diff]);
  const total = useMemo(() => files.reduce((n, f) => n + f.hunks.reduce((m, h) => m + h.rows.length, 0), 0), [files]);
  const [all, setAll] = useState(false);
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    if (!expanded) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setExpanded(false); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [expanded]);

  return (
    <div className={styles.root}>
      {variant === 'desktop' && (
        <div className={styles.tools}>
          <button type="button" className={styles.btn} onClick={() => setExpanded(true)}>Expand</button>
        </div>
      )}
      <DiffBody files={files} all={all} />
      {!all && total > DIFF_ROW_LIMIT && (
        <button type="button" className={styles.more} onClick={() => setAll(true)}>Show all {total} rows</button>
      )}
      {expanded && createPortal(
        <div className={styles.backdrop} onClick={() => setExpanded(false)}>
          <div className={styles.overlay} role="dialog" aria-label={`Diff: ${title}`} onClick={e => e.stopPropagation()}>
            <div className={styles.overlayHead}>
              <span className={styles.overlayTitle}>{title}</span>
              <span className={styles.overlaySummary}>{diffSummary(files)}</span>
              <button type="button" className={styles.btn} onClick={() => setExpanded(false)} aria-label="Close diff">Close</button>
            </div>
            <div className={styles.overlayBody}><DiffBody files={files} all wide /></div>
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
});
