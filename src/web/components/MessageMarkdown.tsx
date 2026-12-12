import Markdown from "react-markdown";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";

const plugins = [remarkGfm, remarkBreaks];

/** Partial and complete replies share the same parser and default URL sanitization. */
export function MessageMarkdown({ text, localFile }: { readonly text: string; readonly localFile?: boolean }) {
  return (
    <div
      className="min-w-0 text-sm leading-relaxed [overflow-wrap:anywhere] [&>*+*]:mt-3
        [&_a]:text-accent [&_a]:underline [&_a]:underline-offset-2
        [&_h1]:text-xl [&_h2]:text-lg [&_h3]:text-base [&_:is(h1,h2,h3,h4,h5,h6)]:font-semibold
        [&_ul]:list-disc [&_ol]:list-decimal [&_:is(ul,ol)]:pl-5 [&_li+li]:mt-1
        [&_blockquote]:border-l-2 [&_blockquote]:border-default [&_blockquote]:pl-3 [&_blockquote]:text-muted
        [&_pre]:overflow-x-auto [&_pre]:rounded-xl [&_pre]:bg-default/60 [&_pre]:p-3
        [&_code]:text-[0.9em] [&_:not(pre)>code]:rounded [&_:not(pre)>code]:bg-default [&_:not(pre)>code]:px-1
        [&_table]:block [&_table]:overflow-x-auto [&_:is(td,th)]:border [&_:is(td,th)]:border-default [&_:is(td,th)]:p-2"
    >
      <Markdown components={localFile ? {
        img: ({alt}) => <span>{alt}</span>,
        a: ({href, children}) => href && /^https?:\/\//i.test(href)
          ? <a href={href} target="_blank" rel="noopener noreferrer">{children}</a> : <span>{children}</span>,
      } : undefined} skipHtml remarkPlugins={plugins}>{text}</Markdown>
    </div>
  );
}
