import { useEffect, useState } from 'react';
import { Link, Route, Routes } from 'react-router';
import { DecisionNote } from '../foundation/DecisionNote.js';
import { PageState } from '../foundation/PageState.js';
import { usePermissions } from '../foundation/Permissions.js';
import { errorKind, object } from './model.js';
import { OfferList } from './OfferList.js';
import { OfferMailPage } from './OfferMailPage.js';
import { OfferSettings } from './OfferSettings.js';
import { m } from './messages.js';
import './offers.css';

export function OffersPage() {
  return (
    <Routes>
      <Route path=":id/mail" element={<OfferMailPage />} />
      <Route path="*" element={<OfferReadPage />} />
    </Routes>
  );
}
function OfferReadPage() {
  const { snapshot, ensure, loading, error } = usePermissions();
  const offer = snapshot.objects[object];
  const allowed = !loading && !error && !!offer && !offer.summary;
  const [denied, setDenied] = useState(false);
  // 快照摘要和明细请求未完成时都不能判为拒权。明确拒绝不会在快照中写入明细。
  useEffect(() => {
    if (loading || error || allowed) return;
    const controller = new AbortController();
    void ensure(object, controller.signal).then((detail) => {
      if (!controller.signal.aborted) setDenied(!detail);
    });
    return () => controller.abort();
  }, [ensure, loading, error, allowed]);
  const pending = <PageState kind={denied && !loading ? 'forbidden' : 'loading'} />;
  const fallback = error ? <PageState kind={errorKind(error)} /> : pending;
  return (
    <div className="offers-page">
      <nav className="offer-links">
        <Link to="/offers">{m.back}</Link>
        {allowed && <Link to="/offers/settings">{m.settings}</Link>}
      </nav>
      <Routes>
        <Route index element={<OfferList />} />
        <Route
          path="settings"
          element={
            <>
              <DecisionNote id="offers" />
              {allowed ? <OfferSettings /> : fallback}
            </>
          }
        />
        <Route path="*" element={<PageState kind="not-found" />} />
      </Routes>
    </div>
  );
}
