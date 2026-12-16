import React, { useEffect, useMemo, useState } from 'react';

const LEGACY_URL = './1x';

const stages = [
  {
    number: '01', label: 'DISCOVER', title: 'Start with the code that matters.',
    body: 'OptiPrune begins at real entry points, not a pile of naming guesses. It finds the workspace boundaries, package contracts, scripts, and conventions that shape what your code can reach.', signal: 'entry points mapped',
  },
  {
    number: '02', label: 'TRACE', title: 'Follow every edge with context.',
    body: 'Imports are only the beginning. The graph follows exports, members, dynamic paths, package maps, generated routes, and framework evidence so â€œunusedâ€ never means â€œunexplained.â€', signal: 'module paths traced',
  },
  {
    number: '03', label: 'VERIFY', title: 'Make uncertainty visible.',
    body: 'Proven reachability is bright. An unknown dynamic boundary stays amber. Each finding carries confidence, source location, and evidence so your team can choose the right level of caution.', signal: 'uncertainty surfaced',
  },
  {
    number: '04', label: 'PRUNE', title: 'Remove less. Understand more.',
    body: 'Fixes are explicit, reviewable, and dry-run first. Preview the diff, keep the audit trail, then prune only the paths your codebase can actually prove are safe to remove.', signal: 'dry-run ready',
  },
];

const features = [
  ['Reachability', 'See files, exports, members, packages, and logic through one evidence graph.', '01'],
  ['Confidence', 'Separate proven findings from uncertainty instead of collapsing both into a warning.', '02'],
  ['Context', 'Plugins add the conventions your framework, runtime, test runner, or workspace already knows.', '03'],
  ['Controlled fixes', 'Dry-run first. Choose the fix surface. Review the diff. Keep the final decision yours.', '04'],
];

function Mark({ compact = false }) {
  return <img className={`brand-logo ${compact ? 'brand-logo--compact' : ''}`} src="/optiprune-logo.svg" alt="" aria-hidden="true" />;
}

export default function App() {
  const [wordIndex, setWordIndex] = useState(0);
  const [activeStage, setActiveStage] = useState(0);
  const words = useMemo(() => ['traces', 'understands', 'verifies', 'prunes'], []);

  useEffect(() => {
    const timer = window.setInterval(() => setWordIndex((current) => (current + 1) % words.length), 2800);
    return () => window.clearInterval(timer);
  }, [words.length]);

  useEffect(() => {
    const observers = stages.map((_, index) => {
      const node = document.querySelector(`[data-stage="${index}"]`);
      if (!node) return null;
      const observer = new IntersectionObserver(([entry]) => {
        if (entry.isIntersecting) setActiveStage(index);
      }, { rootMargin: '-32% 0px -48% 0px', threshold: 0.01 });
      observer.observe(node);
      return observer;
    });
    return () => observers.forEach((observer) => observer?.disconnect());
  }, []);

  return (
    <div className="site-shell">
      <div className="grain" aria-hidden="true" />
      <header className="topbar">
        <a className="wordmark" href="#top" aria-label="OptiPrune 2.0 home"><Mark /><span>OPTIPRUNE</span><em>2.0</em></a>
        <nav className="nav-links" aria-label="Main navigation">
          <a href="#story">How it works</a><a href="#proof">Why 2.0</a><a href="#integrations">Integrations</a><a href="./docs">Docs</a><a href="./blog">Blog</a><a href="./plugins">Plugins</a>
          <a className="legacy-link" href={LEGACY_URL}>1.x site <span>â†—</span></a>
        </nav>
        <a className="nav-cta" href="https://github.com/optiprune/core" target="_blank" rel="noreferrer">View the source <span>â†—</span></a>
      </header>

      <main id="top">
        <section className="hero section-pad">
          <div className="hero-copy">
            <div className="eyebrow"><span className="eyebrow-dot" /> STATIC ANALYSIS, WITH A PULSE</div>
            <h1><span className="hero-line">The analyzer that</span><span className="hero-line cycling-word" key={words[wordIndex]} aria-live="polite">{words[wordIndex]}</span><span className="hero-line">what your codebase can prove.</span></h1>
            <p className="hero-lede">OptiPrune 2.0 builds an evidence graph from your real entry points, then shows what is used, what is uncertain, and what can be safely pruned.</p>
            <div className="hero-actions"><a className="button button--lime" href="#story">See it think <span>â†“</span></a><a className="button button--ghost" href="https://www.npmjs.com/package/@optiprune/cli" target="_blank" rel="noreferrer">Install the CLI <span>â†—</span></a></div>
            <div className="hero-meta"><span>Node.js 20+</span><span className="meta-separator" /><span>TypeScript + JavaScript</span><span className="meta-separator" /><span>MIT licensed</span></div>
          </div>
          <div className="hero-instrument" aria-label="Animated sample OptiPrune CLI report">
            <div className="instrument-top"><span><i className="status-dot" /> CLI report / sample run</span><span>v2.0.0-alpha.3</span></div>
            <div className="instrument-body">
              <div className="terminal-mini"><div className="terminal-line"><span className="terminal-prompt">$</span> optiprune analyze <span className="terminal-muted">--rootDir .</span></div><div className="terminal-output"><span className="terminal-dim">Optiprune Analysis Report v2.0.0-alpha.3</span><br /><span className="terminal-dim">Root: /your/project</span><br /><br /><span className="terminal-dim">Summary:</span><br />&nbsp;&nbsp;Files: 4 discovered, 4 parsed<br />&nbsp;&nbsp;Findings: 0 total (0 errors, 0 warnings)<br /><br /><span className="terminal-lime">âœ”</span> No issues found!</div><div className="terminal-cursor" /></div>
              <MiniGraph activeStage={activeStage} />
            </div>
          </div>
          <div className="scroll-cue"><span className="scroll-line" /> scroll to follow the signal</div>
        </section>

        <section className="ticker" aria-label="Product principles"><div className="ticker-track"><div className="ticker-group"><span>REAL ENTRY POINTS</span><b>âœ³</b><span>VISIBLE UNCERTAINTY</span><b>âœ³</b><span>CONFIDENCE-GATED FIXES</span></div><div className="ticker-group" aria-hidden="true"><span>REAL ENTRY POINTS</span><b>âœ³</b><span>VISIBLE UNCERTAINTY</span><b>âœ³</b><span>CONFIDENCE-GATED FIXES</span></div><div className="ticker-group" aria-hidden="true"><span>REAL ENTRY POINTS</span><b>âœ³</b><span>VISIBLE UNCERTAINTY</span><b>âœ³</b><span>CONFIDENCE-GATED FIXES</span></div><div className="ticker-group" aria-hidden="true"><span>REAL ENTRY POINTS</span><b>âœ³</b><span>VISIBLE UNCERTAINTY</span><b>âœ³</b><span>CONFIDENCE-GATED FIXES</span></div></div></section>

        <section className="story section-pad" id="story">
          <div className="story-intro"><div className="eyebrow"><span className="eyebrow-dot" /> THE SIGNAL THREAD</div><h2>Watch a codebase become legible.</h2><p>Scroll through the same sequence OptiPrune follows under the hood. The graph stays with you while the evidence changes state.</p></div>
          <div className="story-layout"><div className="story-steps">{stages.map((stage, index) => <article className={`story-step ${activeStage === index ? 'is-active' : ''}`} data-stage={index} key={stage.label}><div className="step-marker"><span>{stage.number}</span><i /></div><div className="step-copy"><div className="step-label">{stage.label}</div><h3>{stage.title}</h3><p>{stage.body}</p><div className="step-signal"><span className="signal-pip" /> {stage.signal}</div></div></article>)}</div><div className="graph-sticky"><div className="graph-frame"><div className="graph-frame-head"><span>evidence.graph</span><span><i className="graph-live" /> {stages[activeStage].label.toLowerCase()}</span></div><EvidenceGraph activeStage={activeStage} /><div className="graph-legend"><span><i className="legend-dot legend-dot--lime" /> proven</span><span><i className="legend-dot legend-dot--cyan" /> traced</span><span><i className="legend-dot legend-dot--amber" /> uncertain</span></div><div className="graph-caption"><span className="caption-number">{stages[activeStage].number}</span><span>{stages[activeStage].signal}</span><span className="caption-line" /></div></div></div></div>
        </section>

        <section className="proof section-pad" id="proof"><div className="section-heading"><div><div className="eyebrow"><span className="eyebrow-dot" /> WHY 2.0</div><h2>Less noise. More evidence.</h2></div><p>Built for teams that want to move quickly without turning cleanup into a trust exercise.</p></div><div className="proof-grid"><div className="proof-card proof-card--large"><span className="card-kicker">THE REPORT</span><h3>Every finding comes with a reason.</h3><p>File, rule, location, confidence, and evidence. Not just a red lineâ€”an answer you can discuss.</p><div className="report-window"><div className="report-header"><span><i className="report-icon" /> analysis.report</span><span>4 findings</span></div><ReportRow tone="amber" name="unused-export" location="src/ui/Chart.tsx:18:14" level="high" /><ReportRow tone="coral" name="unreachable-file" location="src/legacy/OldChart.tsx:1:1" level="medium" /><ReportRow tone="lime" name="dynamic-path" location="src/routes/[slug].tsx:42:7" level="safe" /></div></div></div></section>

        <section className="capabilities section-pad" id="integrations"><div className="section-heading"><div><div className="eyebrow"><span className="eyebrow-dot" /> BUILT TO FIT THE WORKFLOW</div><h2>One analyzer.<br /><span>More context.</span></h2></div><a className="text-link" href="./plugins">Explore the plugin registry <span>â†—</span></a></div><div className="capability-list">{features.map(([title, body, number]) => <article className="capability-row" key={title}><span className="capability-number">{number}</span><h3>{title}</h3><p>{body}</p><span className="row-arrow">â†—</span></article>)}</div></section>

        <section className="final-cta section-pad"><div className="final-cta-glow" aria-hidden="true" /><div className="eyebrow"><span className="eyebrow-dot" /> READY WHEN YOU ARE</div><h2>Trace what your<br /><span>codebase can prove.</span></h2><p>Start with a scan. Keep the uncertainty visible. Make the next cleanup deliberate.</p><div className="hero-actions"><a className="button button--lime" href="https://www.npmjs.com/package/@optiprune/cli" target="_blank" rel="noreferrer">Install OptiPrune <span>â†—</span></a><a className="button button--ghost" href={LEGACY_URL}>Open the 1.x website <span>â†—</span></a></div></section>
      </main>

      <footer className="footer section-pad"><a className="wordmark" href="#top"><Mark compact /><span>OPTIPRUNE</span><em>2.0</em></a><span className="footer-note">Static analysis, with a pulse.</span><div className="footer-links"><a href="https://github.com/optiprune/core" target="_blank" rel="noreferrer">GitHub â†—</a><a href="./docs">Docs â†—</a><a href="./blog">Blog â†—</a><a href="./plugins">Plugins â†—</a><a href={LEGACY_URL}>Legacy 1.x â†—</a></div><span className="footer-copyright">Â© 2026 DreamLongYT Â· MIT</span></footer>
    </div>
  );
}

function ReportRow({ tone, name, location, level }) { return <div className="report-row"><span className={`report-severity report-severity--${tone}`}>{tone === 'lime' ? 'âœ“' : tone === 'amber' ? '!' : 'Ã—'}</span><span><b>{name}</b><small>{location}</small></span><em>{level}</em></div>; }

function MiniGraph({ activeStage }) {
  const nodes = [{ x: 24, y: 50, type: 'root' }, { x: 48, y: 28, type: 'lime' }, { x: 69, y: 42, type: 'cyan' }, { x: 47, y: 73, type: 'amber' }, { x: 78, y: 78, type: 'muted' }];
  return <div className="mini-graph" aria-hidden="true"><div className="mini-graph-label">evidence graph / illustrative</div><svg viewBox="0 0 100 100" role="presentation"><path className="mini-edge mini-edge--one" d="M24 50 L48 28 L69 42 L78 78 M24 50 L47 73 L78 78" /><path className={`mini-edge mini-edge--two stage-${activeStage}`} d="M24 50 L69 42 M48 28 L47 73" />{nodes.map((node, index) => <circle key={index} className={`mini-node mini-node--${node.type}`} cx={node.x} cy={node.y} r={node.type === 'root' ? 5 : 4} />)}</svg></div>;
}

function EvidenceGraph({ activeStage }) {
  const lines = [['M90 180 C170 105 200 150 270 108', 'edge edge--lime'], ['M90 180 C140 232 222 220 310 242', 'edge edge--lime'], ['M270 108 C325 55 370 92 430 70', 'edge edge--cyan'], ['M270 108 C325 145 375 128 430 154', 'edge edge--cyan'], ['M310 242 C360 220 388 252 456 232', 'edge edge--amber'], ['M430 154 C472 125 490 164 530 150', 'edge edge--muted'], ['M430 70 C490 54 490 88 548 98', 'edge edge--lime']];
  const nodes = [{ x: 90, y: 180, label: 'entry', kind: 'root' }, { x: 270, y: 108, label: 'index.ts', kind: 'lime' }, { x: 310, y: 242, label: 'routes', kind: 'amber' }, { x: 430, y: 70, label: 'core', kind: 'lime' }, { x: 430, y: 154, label: 'ui', kind: 'cyan' }, { x: 456, y: 232, label: 'legacy', kind: 'muted' }, { x: 548, y: 98, label: 'report', kind: 'lime' }];
  return <svg className="evidence-svg" viewBox="0 0 620 320" role="img" aria-label="Animated evidence graph"><defs><filter id="glow"><feGaussianBlur stdDeviation="3" result="coloredBlur" /><feMerge><feMergeNode in="coloredBlur" /><feMergeNode in="SourceGraphic" /></feMerge></filter></defs>{lines.map(([d, className], index) => <path key={index} d={d} className={`${className} stage-${activeStage}`} />)}{nodes.map((node) => <g key={node.label} className={`evidence-node evidence-node--${node.kind} stage-${activeStage}`}><circle cx={node.x} cy={node.y} r={node.kind === 'root' ? 11 : 8} /><text x={node.x + 15} y={node.y + 4}>{node.label}</text></g>)}</svg>;
}
