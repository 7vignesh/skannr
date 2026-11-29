import CodeBlock from '../CodeBlock'
import { Callout, C, Table } from '../prose'
import ttlSource from '../examples/ttl-cache.source.txt?raw'
import ttlSkeleton from '../examples/ttl-cache.skeleton.txt?raw'

/** AST skeleton compression, with a real before and after. */
export default function AstSkeletonCompression() {
  return (
    <>
      <p>
        A skeleton is a copy of a file that keeps what a reader needs to know <em>what is there</em> and drops <em>how it
        works</em>. Skannr builds skeletons of TypeScript and JavaScript files by parsing them with{' '}
        <C>ts-morph</C>, so it works from the syntax tree and not from text patterns.
      </p>

      <h2>A real before and after</h2>
      <p>
        Here is a 50-line TypeScript file, then the skeleton Skannr builds from it. The skeleton is the real output of{' '}
        <C>buildSkeletonForFile</C>; the only edit is that the temporary directory it was built in is shown as{' '}
        <C>&lt;project&gt;</C>.
      </p>
      <CodeBlock language="typescript" filename="src/ttl-cache.ts (source, 50 lines)">
        {ttlSource}
      </CodeBlock>
      <CodeBlock language="typescript" filename="skeleton (48 lines)">
        {ttlSkeleton}
      </CodeBlock>

      <h2>What is kept and what is replaced</h2>
      <Table
        head={['Kept as written', 'Dropped or changed']}
        rows={[
          ['Import statements', 'Function, method and constructor bodies become /* trimmed */'],
          ['Interface bodies, in full (members and their inner doc comments)', 'Most variable values become /* trimmed */. A value is kept only if it is under 50 characters and has no { or =>'],
          ['Type aliases and enums, in full', 'Doc comments on interfaces, type aliases, enums and class properties are dropped. Only classes, methods, functions and variables keep theirs'],
          ['Doc comments (JSDoc) on classes, methods, constructors, functions and variables', 'Only the first JSDoc block is kept when a declaration has two'],
          ['Parameter names, types, modifiers (private, protected, readonly) and the abstract keyword', 'Parameter defaults are dropped and the parameter becomes optional: (a: number = 5) is printed (a?: number)'],
          ['export * from and export { ... } lines, at the end', 'Getters and setters, function overloads (only the implementation is kept), namespaces and everything inside them, and the * of a generator function (function* gen is printed function gen)'],
          ['Non-exported functions, classes and interfaces', 'Members of a class are re-ordered: properties, then methods, then the constructor. Every declaration gets a line-range comment such as // src/file.ts:22-30'],
        ]}
      />
      <p>
        The line-range comments say where each declaration lives in the original file, so an agent that wants a body can
        open exactly those lines. The <C>--json</C> output carries the same ranges in a <C>lineRanges</C> field. A separate
        mode, <C>--with-mapping</C>, replaces each body with a <C>[SYMBOL:name]</C> marker and writes a file an agent can
        use to fetch one body by name; see <a href="/docs/agent-workflows">Agent Context Workflows</a>.
      </p>

      <h2>How much it saves, honestly</h2>
      <p>
        For the file above, the displayed source is 344 tokens and the displayed skeleton is 294, which is 14.5% smaller
        (<C>o200k_base</C>, counted on exactly the text shown). A short file with short bodies saves little because the
        skeleton adds a header and a comment per declaration. The saving grows when functions are long.
      </p>
      <p>
        Over whole directories, skeletons used 60% to 71% fewer tokens than the source on the three projects measured, and
        in one ranking test they were 4.3% <em>larger</em>. See <a href="/docs/benchmarks">Token &amp; Latency Benchmarks</a>.
      </p>

      <Callout tone="warn" title="Four defects you can see in the skeleton above">
        <p>
          <strong>A named type became <C>any</C>.</strong> The source says{' '}
          <C>private entries = new Map&lt;string, CacheEntry&gt;()</C>. The skeleton says <C>private entries: any</C>. Types
          without a written annotation, and some with one, come out as <C>any</C> (
          <a href="https://github.com/7vignesh/skannr/issues/29">issue #29</a>).
        </p>
        <p>
          <strong><C>| undefined</C> was dropped.</strong> <C>get</C> returns <C>string | undefined</C> in the source and{' '}
          <C>string</C> in the skeleton. An agent reading only the skeleton would believe <C>get</C> never returns nothing
          (<a href="https://github.com/7vignesh/skannr/issues/29">issue #29</a>).
        </p>
        <p>
          <strong>Your local path appears in the type of <C>cache</C>.</strong> It is printed as{' '}
          <C>import(&quot;&lt;project&gt;/src/ttl-cache&quot;).TtlCache</C>, where <C>&lt;project&gt;</C> stands in for the
          real absolute path on your machine. That path goes to whatever receives the skeleton, and it makes the skeleton
          longer the deeper your project sits (<a href="https://github.com/7vignesh/skannr/issues/28">issue #28</a>).
        </p>
        <p>
          <strong>The logic of <C>loadFromFile</C> is gone,</strong> as intended. You can see that it takes a path, a cache
          and a time and returns a number, but not that it skips lines without an <C>=</C>. If the answer to your question
          is in that logic, a skeleton cannot give it to you.
        </p>
      </Callout>

      <h2>Other languages</h2>
      <p>
        TypeScript and JavaScript (<C>.ts .tsx .js .jsx .mjs .cjs</C>) are parsed with <C>ts-morph</C>. Python, Go, Rust and
        Java (<C>.py .pyi .go .rs .java</C>) are parsed with tree-sitter, using the official grammars bundled with the
        package. Both produce the same kind of skeleton: signatures and types kept, bodies replaced, and the exact line
        range of every symbol. Symbols are named the same way in every language, for example <C>class Foo</C>,{' '}
        <C>function add</C>, <C>Foo.bar</C>, a Go method as <C>Point.Move</C> and a Rust trait implementation as{' '}
        <C>impl Display for Point</C>.
      </p>
      <CodeBlock language="text" filename="skannr skeleton sample.go  (the line-range part of the output)">
        {`5-8	struct Point
10-12	interface Shape
15-15	type ID
16-16	struct Pair
19-21	Point.Dist
23-25	Point.Move
27-29	Stack.Push
31-34	function Add`}
      </CodeBlock>
      <p>
        Every other file comes back as its first 50 lines, unchanged, with no header. Before 0.3.0 that also happened to
        Python, Go, Rust and Java, because their parser never started (
        <a href="https://github.com/7vignesh/skannr/issues/37">issue #37</a>). The measurements on these pages are of
        TypeScript only.
      </p>
    </>
  )
}
