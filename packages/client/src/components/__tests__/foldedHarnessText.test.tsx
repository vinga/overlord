import React from 'react';
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { FoldedHarnessText } from '../detail/messageParts';

describe('FoldedHarnessText', () => {
  it('starts folded: the skill name, not its instructions', () => {
    const html = renderToStaticMarkup(
      <FoldedHarnessText content={'Base directory for this skill: /x/skills/hy-feature-release\n\n# Goal'}>
        <p>FULL BODY</p>
      </FoldedHarnessText>,
    );
    expect(html).toContain('Skill · hy-feature-release');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain('FULL BODY');
  });
});
