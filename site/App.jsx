import {
  MantineProvider,
  createTheme,
  localStorageColorSchemeManager,
  useComputedColorScheme,
} from '@mantine/core';
import {lazy, Suspense, useLayoutEffect} from 'react';
import {DeviceReport} from './DeviceReport.jsx';
import {HostedReport, RunList} from './Hosted.jsx';
import {SiteFooter, SiteHeader} from './Layout.jsx';

const Admin = lazy(() => import('./Admin.jsx'));
const storageKey = 'calibration-report-theme';
const colorManager = localStorageColorSchemeManager({key: storageKey});
const mantineTheme = createTheme({
  // Mantine uses ten steps, from pale surfaces to dark text.
  colors: {
    ocean: ['#f4fbfd', '#dff1f8', '#bfe1f1', '#8ecae6', '#219ebc',
      '#197f9b', '#116882', '#0a5069', '#023047', '#100e1b'],
  },
  primaryColor: 'ocean',
  primaryShade: {light: 8, dark: 3},
  fontFamily: 'Inter, system-ui, sans-serif',
  defaultRadius: 'sm',
});

function LoadedReport() {
  const scheme = useComputedColorScheme('light', {
    getInitialValueInEffect: false,
  });
  useLayoutEffect(() => {
    document.documentElement.dataset.theme = scheme;
  }, [scheme]);
  const query = new URLSearchParams(window.location.search);
  const run = query.get('run');
  const project = query.get('project');
  return (
    <>
      <SiteHeader />
      {query.has('admin') ? (
        <Suspense fallback={<main role="status">Loading administration…</main>}>
          <Admin />
        </Suspense>
      ) : run && project ? (
        <DeviceReport projectKey={project} runKey={run} />
      ) : run ? (
        <HostedReport runKey={run} />
      ) : (
        <RunList projectKey={project} />
      )}
      <SiteFooter scheme={scheme} />
    </>
  );
}
export default function App() {
  return (
    <MantineProvider
      theme={mantineTheme}
      colorSchemeManager={colorManager}
      defaultColorScheme="auto"
    >
      <LoadedReport />
    </MantineProvider>
  );
}
