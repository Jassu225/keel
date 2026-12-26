// /p/<plugin>/<page> — a page a plugin added to the board (docs/keel-plugins.md, "Board pages"). The
// registry is read in the browser (components/PluginPageHost.tsx); this route only names the page.
import { PluginPageHost } from '@/components/PluginPageHost';

export const dynamic = 'force-dynamic';

const decode = (s: string): string => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

export default async function PluginPageRoute({ params }: { params: Promise<{ plugin: string; page: string }> }) {
  const { plugin, page } = await params;
  return <PluginPageHost plugin={decode(plugin)} page={decode(page)} />;
}
