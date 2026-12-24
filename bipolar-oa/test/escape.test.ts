/**
 * T18 前端安全测试：确保消息正文组件纯文本安全渲染（零 dangerouslySetInnerHTML，彻底免疫 XSS）。
 */
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MessageBody } from '../web/src/components/ui/Common.js';

describe('前端消息正文防 XSS 安全渲染', () => {
  it('AI 或用户提交的恶意脚本标签与事件属性均被完全转义为纯文本', () => {
    const evil = '<script>alert(1)</script><img src=x onerror=alert(2)> `<code>`';
    const html = renderToStaticMarkup(React.createElement(MessageBody, { text: evil }));
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img ');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('&lt;img src=x onerror=alert(2)&gt;');
  });
});
