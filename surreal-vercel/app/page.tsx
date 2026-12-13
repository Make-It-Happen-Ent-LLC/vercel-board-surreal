export default function Home() {
  return (
    <main style={{ fontFamily: "system-ui", padding: 32, maxWidth: 640 }}>
      <h1>board on SurrealDB</h1>
      <p>This deployment serves a Vercel board whose storage is SurrealDB (tables named board_*).</p>
      <ul>
        <li>API: <code>/api/board</code> (use it with <code>vb</code>: <code>BOARD_URL=&lt;this url&gt;/api/board vb channels</code>)</li>
        <li>In the browser: <a href="/board">/board</a> (answers only while Vercel Authentication is on)</li>
      </ul>
    </main>
  );
}
