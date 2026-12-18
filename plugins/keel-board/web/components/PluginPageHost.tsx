'use client';
// A plugin's page inside the board (docs/keel-plugins.md, "Board pages"): the header and tabs of every
// page, then the plugin's component for the selected project. The registry (plugin-pages/registry.ts) is
// imported here only, in the browser: each page loads as its own chunk, when its tab is opened.
import { Component, lazy, Suspense, useMemo, type ComponentType, type ErrorInfo, type LazyExoticComponent, type ReactNode } from 'react';
import { PLUGIN_PAGES } from '@/plugin-pages/registry';
import { findPluginPage, pluginsOnHere, type PluginPageEntry, type PluginPageProps } from '@/lib/pluginPages';
import { PluginProvider } from '@/lib/plugin-sdk';
import { useShared } from '@/lib/boardData';
import { useSelectedProject } from '@/lib/selectedProject';
import { AppHeader } from './AppHeader';

/** One lazy component per page, made once (a new one per render would remount the page). */
const lazyPages = new Map<string, LazyExoticComponent<ComponentType<PluginPageProps>>>();
function lazyPage(entry: PluginPageEntry): LazyExoticComponent<ComponentType<PluginPageProps>> {
  const key = `${entry.plugin}/${entry.id}`;
  let c = lazyPages.get(key);
  if (!c) {
    c = lazy(entry.load);
    lazyPages.set(key, c);
  }
  return c;
}

/** A page that throws must not take the board with it. */
class PageBoundary extends Component<{ plugin: string; page: string; children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error): { error: Error } {
    return { error };
  }
  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error(`[keel-board] plugin page ${this.props.plugin}/${this.props.page} failed:`, error, info.componentStack);
  }
  render(): ReactNode {
    if (!this.state.error) return this.props.children;
    return (
      <div className="rounded-lg border border-red-900/70 bg-[#1a0b10] px-4 py-3">
        <p className="font-semibold text-red-200">
          The page {this.props.plugin}/{this.props.page} failed
        </p>
        <p className="mt-1.5 wrap-break-word font-mono text-xs text-slate-300">{this.state.error.message}</p>
      </div>
    );
  }
}

const note = (text: ReactNode): ReactNode => <p className="text-sm text-slate-400">{text}</p>;

export function PluginPageHost({ plugin, page }: { plugin: string; page: string }) {
  const { board } = useShared();
  const { id: projectId } = useSelectedProject();
  const entry = findPluginPage(PLUGIN_PAGES, plugin, page);
  const Page = useMemo(() => (entry ? lazyPage(entry) : null), [entry]);
  // The list is this device's own (devices/<self>.projectPlugins); until its daemon publishes one, the page shows wherever it is opened.
  const here = pluginsOnHere(board.devices, board.self, projectId);
  const off = !!entry && !!here && !here.includes(plugin);

  let body: ReactNode;
  if (!entry || !Page) {
    body = note(
      <>
        There is no board page <span className="font-mono text-slate-300">{plugin}/{page}</span>. A plugin&apos;s pages are built into the
        board when it starts (<span className="font-mono text-slate-300">keel-board open</span>); a page that did not compile is on the Errors page.
      </>,
    );
  } else if (!projectId) body = note('Pick a project first.');
  else if (off) body = note(<>The plugin {plugin} is not switched on in this project.</>);
  else {
    body = (
      <PageBoundary key={`${plugin}/${page}`} plugin={plugin} page={page}>
        <PluginProvider plugin={plugin}>
          <Suspense fallback={note('Loading…')}>
            <Page projectId={projectId} plugin={plugin} />
          </Suspense>
        </PluginProvider>
      </PageBoundary>
    );
  }

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100">
      <AppHeader toolbar={<h1 className="text-sm font-semibold text-slate-200">{entry?.title ?? 'Not found'}</h1>} />
      {entry && !off && projectId ? body : <main className="mx-auto max-w-4xl px-5 py-8">{body}</main>}
    </div>
  );
}
