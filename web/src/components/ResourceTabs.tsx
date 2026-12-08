import type { NavView } from "./NavRail";
import { RESOURCE_VIEWS } from "./NavRail";

/** 「资源」里的几页（知识库、Skill、工具、MCP、推荐）顶部的切换标签。 */
export function ResourceTabs({ active, onChange }: { active: NavView; onChange: (view: NavView) => void }) {
  return (
    <div className="resource-switcher" role="tablist" aria-label="资源">
      {RESOURCE_VIEWS.map((item) => {
        const Icon = item.icon;
        return (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={active === item.id}
            className={`resource-switch ${active === item.id ? "active" : ""}`}
            onClick={() => onChange(item.id)}
          >
            <Icon size={15} strokeWidth={1.9} aria-hidden="true" />
            {item.label}
          </button>
        );
      })}
    </div>
  );
}
