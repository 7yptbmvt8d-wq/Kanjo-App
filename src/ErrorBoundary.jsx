import React from "react";

/**
 * Garde-fou global : capture toute erreur de rendu React et affiche un écran
 * propre (au lieu de la "page noire") avec un bouton pour recharger l'app.
 * Évite qu'un bug isolé rende toute l'app inutilisable.
 */
export default class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false };
  }

  static getDerivedStateFromError() {
    return { hasError: true };
  }

  componentDidCatch(error, info) {
    // Trace en console (récupérable via les logs du navigateur / un futur
    // outil de monitoring type Sentry).
    console.error("Erreur non gérée dans l'app:", error, info);
  }

  handleReload = () => {
    // Recharge en forçant le réseau pour récupérer un éventuel correctif.
    window.location.reload();
  };

  render() {
    if (!this.state.hasError) return this.props.children;
    return (
      <div
        style={{
          minHeight: "100vh",
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          gap: "18px",
          padding: "24px",
          textAlign: "center",
          background: "#161411",
          color: "#f1e8d2",
          fontFamily: "ui-serif, Georgia, serif",
        }}
      >
        <div style={{ fontSize: "40px" }}>🙏</div>
        <div style={{ fontSize: "20px", fontWeight: 600 }}>
          Oups, un souci est survenu
        </div>
        <div
          style={{
            fontSize: "14px",
            color: "#b9ad93",
            maxWidth: "280px",
            lineHeight: 1.5,
            fontFamily: "ui-sans-serif, system-ui, sans-serif",
          }}
        >
          L'application a rencontré une erreur. Recharge la page — tes données
          sont en sécurité.
        </div>
        <button
          type="button"
          onClick={this.handleReload}
          style={{
            marginTop: "6px",
            background: "#c9a24d",
            color: "#161411",
            border: "none",
            borderRadius: "999px",
            padding: "12px 26px",
            fontSize: "14px",
            fontWeight: 700,
            fontFamily: "ui-sans-serif, system-ui, sans-serif",
            cursor: "pointer",
          }}
        >
          Recharger l'application
        </button>
      </div>
    );
  }
}
