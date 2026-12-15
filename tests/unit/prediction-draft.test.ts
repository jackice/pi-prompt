import { describe, expect, it } from 'vitest';
import { matchPredictionDraft } from '../../src/prediction/draft.js';

const match = (candidate: string | null, draft: string, options: { cursorAtEnd?: boolean; hasSelection?: boolean; autocompleteOpen?: boolean } = {}) =>
  matchPredictionDraft({ candidate, draft, cursorAtEnd: true, hasSelection: false, autocompleteOpen: false, ...options });

describe('OMP 单候选草稿匹配', () => {
  it.each([
    ['继续检查测试', '', '继续检查测试'],
    ['继续检查测试', '继续', '检查测试'],
    ['Review changes', 'Review ', 'changes'],
    ['检查👩‍💻改动', '检查👩', '‍💻改动'],
    ['é review', 'é ', 'review'],
  ])('仅返回规范候选的完整后缀 %j / %j', (candidate, draft, expected) => {
    expect(match(candidate, draft)).toBe(expected);
  });
  it('普通编辑偏离后退回或清空可以复显，不修改候选', () => {
    const candidate = '继续检查';
    expect(match(candidate, '其它')).toBeUndefined();
    expect(match(candidate, '继')).toBe('续检查');
    expect(match(candidate, '')).toBe(candidate);
    expect(match(candidate, candidate)).toBeUndefined();
    expect(match(candidate, '继')).toBe('续检查');
  });
  it.each([
    [null, ''], ['', ''], ['继续', '继续'], ['继续', '继续检查'],
    ['继续', '继续\n'], ['👩‍💻', '\ud83d'],
  ])('非严格单行前缀不得接受 %j / %j', (candidate, draft) => expect(match(candidate, draft)).toBeUndefined());
  it.each([{ cursorAtEnd: false }, { hasSelection: true }, { autocompleteOpen: true }])('原生编辑状态优先 %j', options => {
    expect(match('继续检查', '继续', options)).toBeUndefined();
  });
});
