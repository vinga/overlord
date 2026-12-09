import React, { useState, useMemo } from 'react';
import { useToolTextPrefs, toggleBreakNewlines, toggleWrap, unescapeToolText } from '../../hooks/useToolTextPrefs';
import styles from '../DetailPanel.module.css';
import { DiffViewer } from '../DiffViewer';
import { isImagePath, localImageSrc } from '../../lib/localImage';
import { isFilePath, trimPath } from './statusParts';

export interface ToolEntryProps {
  tool: { toolName?: string; content?: string; inputJson?: string; resultJson?: string; isError?: boolean; durationMs?: number; oldString?: string; newString?: string; oldStringTruncated?: boolean; newStringTruncated?: boolean; timestamp?: string };
  diffKey: string;
  argsKey: string;
  resultKey: string;
  expandedDiffs: Set<string>;
  setExpandedDiffs: React.Dispatch<React.SetStateAction<Set<string>>>;
  expandedArgs: Set<string>;
  setExpandedArgs: React.Dispatch<React.SetStateAction<Set<string>>>;
  expandedResults: Set<string>;
  setExpandedResults: React.Dispatch<React.SetStateAction<Set<string>>>;
  ideName?: string;
  showRunning?: boolean;
  showDuration?: boolean;
  sessionState?: string;
  styles: Record<string, string>;
  cwd?: string;
  onAgentClick?: () => void;
  subagentType?: string;
  isInlineExpanded?: boolean;
  onToggleInline?: () => void;
}

export function ToolEntry({
  tool,
  diffKey,
  argsKey,
  resultKey,
  expandedDiffs,
  setExpandedDiffs,
  expandedArgs,
  setExpandedArgs,
  expandedResults,
  setExpandedResults,
  ideName,
  showRunning,
  showDuration,
  sessionState,
  styles,
  cwd,
  onAgentClick,
  subagentType,
  isInlineExpanded,
  onToggleInline,
}: ToolEntryProps) {
  const hasDiff = (tool.toolName === 'Edit' || tool.toolName === 'Write') && tool.newString !== undefined;
  const isDiffExpanded = expandedDiffs.has(diffKey);
  const isArgsExpanded = expandedArgs.has(argsKey);
  const isResultExpanded = expandedResults.has(resultKey);
  const skillName = tool.toolName === 'Skill' && tool.inputJson
    ? (() => { try { return (JSON.parse(tool.inputJson) as { skill?: string }).skill ?? null; } catch { return null; } })()
    : null;
  const { breakNewlines, wrap } = useToolTextPrefs();
  const argsText = useMemo(
    () => (isArgsExpanded && breakNewlines && tool.inputJson) ? unescapeToolText(tool.inputJson) : tool.inputJson,
    [tool.inputJson, breakNewlines, isArgsExpanded],
  );
  const resultText = useMemo(
    () => (isResultExpanded && breakNewlines && tool.resultJson) ? unescapeToolText(tool.resultJson) : tool.resultJson,
    [tool.resultJson, breakNewlines, isResultExpanded],
  );
  const showTextToggles = (isArgsExpanded && tool.inputJson) || (isResultExpanded && tool.resultJson);
  const readImageSrc = useMemo(() => {
    if (tool.toolName !== 'Read') return null;
    let path = tool.content && isFilePath(tool.content) ? tool.content : '';
    if (!path && tool.inputJson) {
      try { path = (JSON.parse(tool.inputJson) as { file_path?: string }).file_path ?? ''; } catch { /* partial json */ }
    }
    return path && isImagePath(path) ? localImageSrc(path) : null;
  }, [tool.toolName, tool.content, tool.inputJson]);
  const [imageOpen, setImageOpen] = useState(false);
  return (
    <div className={styles.toolEntry}>
      <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 4 }}>
        {tool.inputJson ? (
          <button
            className={styles.toolNameClickable}
            onClick={() => setExpandedArgs(prev => {
              const next = new Set(prev);
              if (next.has(argsKey)) next.delete(argsKey); else next.add(argsKey);
              return next;
            })}
          >
            ⚡ {tool.toolName}
          </button>
        ) : (
          <span className={styles.toolName}>⚡ {tool.toolName}</span>
        )}
        {hasDiff && (
          <button
            className={styles.diffToggle}
            onClick={() => setExpandedDiffs(prev => {
              const next = new Set(prev);
              if (next.has(diffKey)) next.delete(diffKey); else next.add(diffKey);
              return next;
            })}
          >
            diff
          </button>
        )}
        {tool.resultJson && (
          <button
            className={`${styles.diffToggle} ${tool.isError ? styles.resultToggleError : styles.resultToggle}`}
            onClick={() => setExpandedResults(prev => {
              const next = new Set(prev);
              if (next.has(resultKey)) next.delete(resultKey); else next.add(resultKey);
              return next;
            })}
          >
            {tool.isError ? 'error' : 'result'}
          </button>
        )}
        {readImageSrc && (
          <button
            className={`${styles.diffToggle} ${imageOpen ? styles.resultToggle : ''}`}
            onClick={(e) => { e.stopPropagation(); setImageOpen(v => !v); }}
            title={imageOpen ? 'Hide image' : 'Show image'}
          >
            image
          </button>
        )}
        {showRunning && sessionState === 'working' && tool.durationMs === undefined && (
          <span className={styles.toolRunningSpinner} />
        )}
        {showDuration && tool.durationMs !== undefined && (
          <span className={styles.toolDuration} title="Duration">
            <svg width="9" height="9" viewBox="0 0 16 16" fill="currentColor" style={{ marginRight: 2, verticalAlign: -0.5 }}>
              <path d="M6.5.5a.5.5 0 00 0 1h3a.5.5 0 000-1zM8 3a6 6 0 100 12A6 6 0 008 3zm0 1.5a4.5 4.5 0 110 9 4.5 4.5 0 010-9zM8.25 5a.75.75 0 00-1.5 0v3.5c0 .414.336.75.75.75H10a.75.75 0 000-1.5H8.25z"/>
            </svg>
            took {tool.durationMs < 100 ? '<0.1' : (tool.durationMs / 1000).toFixed(1)}<span style={{ opacity: 0.6 }}>s</span>
          </span>
        )}
        {onAgentClick && (
          <button
            className={styles.agentViewLink}
            onClick={(e) => { e.stopPropagation(); onAgentClick(); }}
            title="Open subagent detail"
          >
            <svg width="11" height="11" viewBox="0 0 16 16" fill="currentColor" style={{ marginRight: 3, verticalAlign: -1 }}>
              <path d="M8 8a3 3 0 100-6 3 3 0 000 6zm5 5.5a.5.5 0 01-1 0v-.5A2.5 2.5 0 009.5 10.5h-3A2.5 2.5 0 004 13v.5a.5.5 0 01-1 0V13a3.5 3.5 0 013.5-3.5h3A3.5 3.5 0 0113 13v.5z"/>
            </svg>
            {subagentType && subagentType !== 'unknown' ? subagentType : 'view agent'}
          </button>
        )}
        {onToggleInline && (
          <button
            className={styles.agentInlineToggle}
            onClick={(e) => { e.stopPropagation(); onToggleInline(); }}
            title={isInlineExpanded ? 'Collapse subagent conversation' : 'Expand subagent conversation'}
          >
            {isInlineExpanded ? '▾' : '▸'}
          </button>
        )}
        {tool.content && (
          isFilePath(tool.content)
            ? <button className={styles.toolDescLink} title={tool.content} onClick={(e) => { e.stopPropagation(); window.dispatchEvent(new CustomEvent('overlord:openFile', { detail: { path: tool.content } })); }}>{trimPath(tool.content, cwd)}</button>
            : <span className={styles.toolDesc}>{tool.content}</span>
        )}
        {skillName && <span className={styles.toolDesc}>{skillName}</span>}
      </div>
      {showTextToggles && (
        <div className={styles.argsViewToggles}>
          <button
            className={`${styles.argsViewToggle} ${breakNewlines ? styles.argsViewToggleActive : ''}`}
            title="Render escaped \n and \t as real line breaks"
            onClick={(e) => { e.stopPropagation(); toggleBreakNewlines(); }}
          >
            \n
          </button>
          <button
            className={`${styles.argsViewToggle} ${wrap ? styles.argsViewToggleActive : ''}`}
            title="Soft-wrap long lines"
            onClick={(e) => { e.stopPropagation(); toggleWrap(); }}
          >
            wrap
          </button>
        </div>
      )}
      {isArgsExpanded && argsText && (
        <pre className={`${styles.argsView} ${wrap ? styles.argsViewWrap : ''}`}>{argsText}</pre>
      )}
      {isResultExpanded && resultText && (
        <pre className={`${styles.argsView} ${wrap ? styles.argsViewWrap : ''} ${tool.isError ? styles.resultViewError : styles.resultView}`}>{resultText}</pre>
      )}
      {readImageSrc && imageOpen && (
        <a href={readImageSrc} target="_blank" rel="noopener noreferrer" className={styles.toolImageLink}>
          <img src={readImageSrc} alt={tool.content ?? 'image'} className={styles.toolImage} loading="lazy" />
        </a>
      )}
      {hasDiff && isDiffExpanded && (
        <DiffViewer
          oldString={tool.oldString ?? ''}
          newString={tool.newString ?? ''}
          oldStringTruncated={tool.oldStringTruncated}
          newStringTruncated={tool.newStringTruncated}
          // For Edit/Write the tool description IS the absolute file path.
          filePath={tool.content && isFilePath(tool.content) ? tool.content : undefined}
          editedAt={tool.timestamp}
          wrap={wrap}
        />
      )}
    </div>
  );
}
