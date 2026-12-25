import { Component, isValidElement, useState, type ReactElement, type ReactNode } from 'react';
import Markdown, { defaultUrlTransform, type Components } from 'react-markdown';
import { checkExternalUrl } from '../shared/links';

// Ответы агентов в Markdown (задача 8.6). Сырой HTML не выполняется и не вставляется:
// он показывается буквальным текстом. Изображения не загружаются. Ссылки открываются
// только по нажатию — через главный процесс во внешнем браузере, только http/https.

interface MdNode {
  type: string;
  value?: string;
  children?: MdNode[];
}

/** HTML внутри Markdown — обычным текстом (иначе он бы просто пропал). */
function htmlAsText() {
  return (tree: MdNode) => {
    const walk = (n: MdNode) => {
      if (n.type === 'html') n.type = 'text';
      n.children?.forEach(walk);
    };
    walk(tree);
  };
}

function plain(children: ReactNode): string {
  if (typeof children === 'string' || typeof children === 'number') return String(children);
  if (Array.isArray(children)) return children.map(plain).join('');
  if (isValidElement<{ children?: ReactNode }>(children)) return plain(children.props.children);
  return '';
}

function CodeBlock({ code, lang }: { code: string; lang: string | null }) {
  const [copied, setCopied] = useState<'ok' | 'fail' | null>(null);
  const copy = () => {
    window.dashboard.copyText(code).then(() => setCopied('ok'), () => setCopied('fail')).finally(() => setTimeout(() => setCopied(null), 1600));
  };
  return (
    <div className="md-code" data-testid="md-code" data-lang={lang ?? ''}>
      <div className="md-code-hd">
        <span className="md-lang">{lang ?? 'код'}</span>
        <button type="button" className="md-copy" data-testid="md-copy" onClick={copy}>
          {copied === 'ok' ? 'Скопировано' : copied === 'fail' ? 'Не скопировано' : 'Копировать'}
        </button>
      </div>
      <pre><code>{code}</code></pre>
    </div>
  );
}

function components(onLinkError: (reason: string) => void): Components {
  return {
    pre: ({ children }) => {
      const child = (Array.isArray(children) ? children[0] : children) as ReactElement<{ className?: string; children?: ReactNode }> | undefined;
      const cls = isValidElement(child) ? child.props.className ?? '' : '';
      const lang = /(?:^|\s)language-([\w+#.-]{1,32})/.exec(cls)?.[1] ?? null;
      const code = plain(isValidElement(child) ? child.props.children : children).replace(/\n$/, '');
      return <CodeBlock code={code} lang={lang} />;
    },
    a: ({ href, children }) => {
      const c = checkExternalUrl(href);
      if (!c.ok) {
        return <span className="md-badlink" data-testid="md-badlink" title={`Ссылка не открывается: ${c.reason}`}>{children}</span>;
      }
      return (
        <a href={c.href} className="md-link" data-testid="md-link" title={c.href} rel="noreferrer noopener"
          onClick={(e) => {
            e.preventDefault();
            window.dashboard.openLink(c.href).then((r) => { if (!r.ok) onLinkError(r.reason); }, (err: unknown) => onLinkError(String(err)));
          }}>
          {children}
        </a>
      );
    },
    // Изображения и другие внешние ресурсы не загружаются — только подпись.
    img: ({ alt }) => <span className="md-img" data-testid="md-img">[изображение{alt ? `: ${alt}` : ''} — не загружается]</span>
  };
}

/** Если разбор неожиданно упадёт, ответ показывается обычным текстом, окно не ломается. */
class Fallback extends Component<{ text: string; children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override componentDidUpdate(prev: { text: string }) {
    if (prev.text !== this.props.text && this.state.failed) this.setState({ failed: false });
  }
  override render() {
    return this.state.failed ? <p className="md-plain">{this.props.text}</p> : this.props.children;
  }
}

export function MarkdownView({ text }: { text: string }) {
  const [linkError, setLinkError] = useState<string | null>(null);
  return (
    <Fallback text={text}>
      <Markdown skipHtml={false} remarkPlugins={[htmlAsText]} urlTransform={defaultUrlTransform} components={components(setLinkError)}>
        {text}
      </Markdown>
      {linkError && <p className="md-note" role="status">{linkError}</p>}
    </Fallback>
  );
}
