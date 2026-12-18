import React, { useState } from 'react';
import styles from './TodoGroup.module.css';

/** The pin fields a step needs — both shells' Pin types satisfy it. */
export interface StepPin {
  id: string;
  title: string;
  text?: string;
  done?: boolean;
  skipped?: boolean;
  note?: string;
  group?: string;
  groupTitle?: string;
}

export interface StepGroup<T extends StepPin> { key: string; title: string; steps: T[] }

/** Step pins bucketed by group, in first-seen order; ungrouped pins are skipped. */
export function groupSteps<T extends StepPin>(pins: readonly T[] | undefined): StepGroup<T>[] {
  const out: StepGroup<T>[] = [];
  for (const p of pins ?? []) {
    if (p.group === undefined) continue;
    let g = out.find(x => x.key === p.group);
    if (!g) { g = { key: p.group, title: p.groupTitle || p.group, steps: [] }; out.push(g); }
    g.steps.push(p);
  }
  return out;
}

const isClosed = (p: StepPin) => !!p.done || !!p.skipped;

/** Closed count, total, and the next step (the first open one). */
export function groupSummary<T extends StepPin>(steps: readonly T[]): { closed: number; total: number; next?: T } {
  return { closed: steps.filter(isClosed).length, total: steps.length, next: steps.find(p => !isClosed(p)) };
}

const stepText = (p: StepPin) => p.text ?? p.title;

/** Every step with its state. Read-only. */
export function StepList({ steps, variant = 'desktop' }: { steps: readonly StepPin[]; variant?: 'desktop' | 'mobile' }) {
  const { next } = groupSummary(steps);
  return (
    <ol className={styles.steps} data-variant={variant}>
      {steps.map(p => {
        const state = p.done ? 'done' : p.skipped ? 'skipped' : p === next ? 'next' : 'open';
        return (
          <li key={p.id} className={styles.step} data-step={p.id} data-state={state}>
            <span className={styles.icon} role="img" aria-label={state}>
              {state === 'done' ? '✅' : state === 'skipped' ? '⏭️' : state === 'next' ? '▶️' : '⬜'}
            </span>
            <span className={styles.body}>
              <span className={styles.text}>{stepText(p)}</span>
              {p.note && <span className={styles.note}>{p.note}</span>}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

/** A group's one line: the next step and the count. */
export function stepsSummary(steps: readonly StepPin[]): string {
  const { closed, total, next } = groupSummary(steps);
  return next ? `${stepText(next)} · ${closed} of ${total}` : `done · ${total} of ${total}`;
}

interface Props {
  title: string;
  steps: StepPin[];
  /** Removes the whole group; no × when absent. */
  onRemove?: () => void;
  /** 'mobile': phone sizes and colours (details sheet). */
  variant?: 'desktop' | 'mobile';
}

/** A script's step checklist inside the TODO list: one line when collapsed
 *  (label, N of M, the next step), every step with its state when expanded.
 *  Read-only — the script that pushed it is the only writer. */
export function TodoGroup({ title, steps, onRemove, variant = 'desktop' }: Props) {
  const [open, setOpen] = useState(false);
  const { closed, total, next } = groupSummary(steps);
  return (
    <div className={styles.group} data-variant={variant} data-step-group={title}>
      <div className={styles.head}>
        <button type="button" className={styles.toggle} aria-expanded={open} onClick={() => setOpen(o => !o)}
          title={open ? 'Collapse steps' : 'Show all steps'}>
          <span className={styles.chevron} aria-hidden>{open ? '▾' : '▸'}</span>
          <span className={styles.title}>{title}</span>
          <span className={styles.count}>{closed} of {total}{next ? '' : ' ✓'}</span>
          {next && !open && <span className={styles.next}><span aria-hidden>▶️ </span><span className={styles.srOnly}>next: </span>{stepText(next)}</span>}
        </button>
        {onRemove && (
          <button type="button" className={styles.remove} aria-label={`Remove steps ${title}`} title="Remove these steps"
            onClick={onRemove}>×</button>
        )}
      </div>
      {open && <StepList steps={steps} variant={variant} />}
    </div>
  );
}
