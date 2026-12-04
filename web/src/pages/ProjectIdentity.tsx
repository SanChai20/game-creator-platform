import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { keyStyle } from '../ui';

interface ProjectIdentityProps {
  project?: { id: string; slug?: string; title: string; cover?: string | null };
  title?: ReactNode;
  badge?: ReactNode;
  subtitle: ReactNode;
}

export function ProjectIdentity({ project, title = project?.title, badge, subtitle }: ProjectIdentityProps) {
  const identityRef = useRef<HTMLDivElement>(null), copyRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const identity = identityRef.current, copy = copyRef.current;
    const header = identity?.parentElement;
    if (!identity || !copy || !header) return;

    const resize = () => {
      const available = header.clientWidth;
      if (!available) return;
      const coverWidth = () => copy.getBoundingClientRect().height * 16 / 10;
      const setWidth = (width: number) => identity.style.setProperty('--project-thumb-width', `${width}px`);

      // Test the side-by-side layout from its widest possible text column. Adding
      // a cover can wrap another line, which in turn needs a slightly wider cover.
      identity.removeAttribute('data-stacked');
      let width = 0;
      for (let pass = 0; pass < 6; pass++) {
        setWidth(width);
        const next = coverWidth();
        if (Math.abs(next - width) < .125) return;
        if (next > available * .45) break;
        width = next;
      }

      identity.setAttribute('data-stacked', '');
      setWidth(coverWidth());
    };

    resize();
    let frame = 0;
    const observer = new ResizeObserver(() => {
      if (!frame) frame = requestAnimationFrame(() => { frame = 0; resize(); });
    });
    observer.observe(copy);
    observer.observe(header);
    return () => { observer.disconnect(); cancelAnimationFrame(frame); };
  }, []);

  return (
    <div className="id ap-project-identity" ref={identityRef}>
      <span className={project ? 'hc-thumb' : 'hc-thumb sk'} style={project && keyStyle(project.slug || project.id)} aria-hidden="true">
        {project?.cover ? <img src={project.cover} alt="" loading="lazy" />
          : project && <b>{(project.title || '?').slice(0, 1).toUpperCase()}</b>}
      </span>
      <div className="ap-project-copy" ref={copyRef}>
        <div className="hc-row wrap">
          <h1>{title}</h1>
          {badge}
        </div>
        <p>{subtitle}</p>
      </div>
    </div>
  );
}
