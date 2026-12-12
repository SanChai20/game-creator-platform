import { type CSSProperties, type ReactNode } from 'react';
import { keyStyle, useTextHeight } from '../ui';

interface ProjectIdentityProps {
  project?: { id: string; slug?: string; title: string; cover?: string | null };
  title?: ReactNode;
  badge?: ReactNode;
  subtitle: ReactNode;
  /** The sub-tabs' header (Selling, Community, Analytics): a small cover and one line of title. */
  compact?: boolean;
}

/** The project's header: a cover beside the title (at most two lines, smaller when it is long) and the subtitle. The
 *  cover is exactly as tall as the title and subtitle together (useTextHeight), so its edges line up with the words. */
export function ProjectIdentity({ project, title = project?.title, badge, subtitle, compact }: ProjectIdentityProps) {
  const len = typeof title === 'string' ? [...title].length : 0;
  const text = useTextHeight<HTMLDivElement>();
  return (
    <div className={'id ap-project-identity match-h' + (compact ? ' compact' : '')} style={len ? { '--title-len': len } as CSSProperties : undefined}>
      <span className={project ? 'hc-thumb' : 'hc-thumb sk'} style={project && keyStyle(project.slug || project.id)} aria-hidden="true">
        {project?.cover ? <img src={project.cover} alt="" loading="lazy" />
          : project && <b>{(project.title || '?').slice(0, 1).toUpperCase()}</b>}
      </span>
      <div className="ap-project-copy" ref={text}>
        <div className="hc-row">
          <h1 title={typeof title === 'string' ? title : undefined}>{title}</h1>
          {badge}
        </div>
        <p>{subtitle}</p>
      </div>
    </div>
  );
}
