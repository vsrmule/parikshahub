import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Link, Navigate, Route, Routes, useNavigate } from 'react-router-dom';
import { session } from './api';
import { Apply, Login, ResultLookup, Verify } from './pages/Public';
import { Candidate } from './pages/Candidate';
import { Department, Review, Staff } from './pages/Staff';
import './style.css';

function Shell() {
  const s = session.get();
  const nav = useNavigate();
  return (
    <>
      <nav>
        <b>ParikshaHub</b> <span className="muted">Saptagiri State Recruitment Board</span>
        <Link to="/results">Results</Link>
        {s ? <>
          <span className="who">{s.name} ({s.role})</span>
          <button className="link" onClick={() => { session.set(null); nav('/'); }}>Log out</button>
        </> : <Link to="/">Log in</Link>}
      </nav>
      <main>
        <Routes>
          <Route path="/" element={s ? <Navigate to={home(s.role)} /> : <Login />} />
          <Route path="/apply" element={<Apply />} />
          <Route path="/results" element={<ResultLookup />} />
          <Route path="/verify/:token" element={<Verify />} />
          <Route path="/candidate" element={s?.role === 'candidate' ? <Candidate /> : <Navigate to="/" />} />
          <Route path="/staff" element={s ? <Staff role={s.role} /> : <Navigate to="/" />} />
          <Route path="/department" element={s ? <Department /> : <Navigate to="/" />} />
          <Route path="/review" element={s ? <Review /> : <Navigate to="/" />} />
        </Routes>
      </main>
    </>
  );
}

const home = (role: string) => (role === 'candidate' ? '/candidate' : role === 'department' ? '/department' : role === 'reviewer' ? '/review' : '/staff');

createRoot(document.getElementById('root')!).render(<StrictMode><BrowserRouter><Shell /></BrowserRouter></StrictMode>);
