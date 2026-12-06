export default function Footer() {
  return (
    <footer className="border-t border-border bg-surface">
      <div className="mx-auto flex max-w-[1200px] flex-wrap gap-5 px-6 py-5 text-sm text-muted">
        <span>Built by Blossom Labs</span>
        <a href="https://github.com/BlossomLabs/unruggable-durin">Source</a>
        <span className="ml-auto">Resolver and verifier have no admin</span>
      </div>
    </footer>
  );
}
