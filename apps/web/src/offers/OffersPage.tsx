import { usePermissions } from '../foundation/Permissions.js';
import { errorKind, object } from './model.js';
import { Link, Route, Routes } from 'react-router';
import { DecisionNote } from '../foundation/DecisionNote.js';
import { PageState } from '../foundation/PageState.js';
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
  const permission = usePermissions(object);
  const offer = permission.snapshot.objects[object];
  const allowed = !permission.error && offer && !offer.summary;
  const denied = <PageState kind={permission.error ? errorKind(permission.error) : 'forbidden'} />;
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
              {allowed ? <OfferSettings /> : denied}
            </>
          }
        />
        <Route path="*" element={<PageState kind="not-found" />} />
      </Routes>
    </div>
  );
}
