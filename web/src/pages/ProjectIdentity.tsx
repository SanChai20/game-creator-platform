import { type CSSProperties, type ReactNode } from 'react';
import { keyStyle } from '../ui';

interface ProjectIdentityProps {
  project?: { id: string; slug?: string; title: string; cover?: string | null };
  title?: ReactNode;
  badge?: ReactNode;
  subtitle: ReactNode;
  /** The sub-tabs' header (Selling, Community, Analytics): a small cover and one line of title. */
  compact?: boolean;
}

/** The project's header: a cover of a fixed size beside the title (at most two lines, smaller when it is long) and the
 *  subtitle, so the header is the same height whatever the title, and the sub-tabs do not move when you switch. */
export function ProjectIdentity({ project, title = project?.title, badge, subtitle, compact }: ProjectIdentityProps) {
  const len = typeof title === 'string' ? [...title].length : 0;
  return (
    <div className={'id ap-project-identity' + (compact ? ' compact' : '')} style={len ? { '--title-len': len } as CSSProperties : undefined}>
      <span className={project ? 'hc-thumb' : 'hc-thumb sk'} style={project && keyStyle(project.slug || project.id)} aria-hidden="true">
        {project?.cover ? <img src={project.cover} alt="" loading="lazy" />
          : project && <b>{(project.title || '?').slice(0, 1).toUpperCase()}</b>}
      </span>
      <div className="ap-project-copy">
        <div className="hc-row">
          <h1 title={typeof title === 'string' ? title : undefined}>{title}</h1>
          {badge}
        </div>
        <p>{subtitle}</p>
      </div>
    </div>
  );
}
