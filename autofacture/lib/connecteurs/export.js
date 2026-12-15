// « Export » : aucun envoi automatique ; les écritures (format FEC) sont téléchargées depuis l'appli et importées
// dans le logiciel du cabinet (Sage, Cegid, EBP, Quadra, ACD…).
"use strict";
module.exports = {
  id: "export", nom: "Export des écritures (FEC) pour tout logiciel", familles: ["compta"],
  capacites: ["export_fec"], champs: [],
  async test(){ return "Export des écritures disponible dans l'onglet Dépenses."; },
};
