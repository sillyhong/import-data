import { useEffect, useRef } from 'react';
import { useLocation } from 'react-router-dom';
import { recordPageView } from './API/analytics';

function PageViewTracker() {
  const { pathname } = useLocation();
  const lastPath = useRef(pathname);
  useEffect(() => {
    if (lastPath.current === pathname) return;
    lastPath.current = pathname;
    recordPageView(pathname);
  }, [pathname]);
  return null;
}

export default PageViewTracker;
