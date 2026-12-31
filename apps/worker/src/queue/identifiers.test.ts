import { expect, it } from "vitest";
import { isBranchRef, isCanonicalRepo } from "./identifiers";

it.each([
  "github.com/equipo/proyecto",
  "github.com/equipo/proyecto.js",
  "gitlab.example.com/Grupo/Subgrupo/Proyecto_1",
  "git-1.interno/equipo/proyecto",
  "gitlab.com/equipo/.github",
  `gitlab.com/equipo/${"a".repeat(255 - "gitlab.com/equipo/".length)}`,
])("accepts the repository %s", (repo) => {
  expect(isCanonicalRepo(repo)).toBe(true);
});

it.each([
  "",
  "proyecto",
  "github.com/proyecto",
  "github.com/Equipo/Proyecto",
  "github.com/equipo/proyecto.git",
  "gitlab.com/equipo/proyecto.git",
  "GitLab.com/equipo/proyecto",
  "https://github.com/equipo/proyecto",
  "ssh://git@github.com/equipo/proyecto",
  "git@github.com:equipo/proyecto",
  "usuario:clave@github.com/equipo/proyecto",
  "github.com:443/equipo/proyecto",
  "github.com./equipo/proyecto",
  ".github.com/equipo/proyecto",
  "-github.com/equipo/proyecto",
  "gíthub.com/equipo/proyecto",
  "/github.com/equipo/proyecto",
  "github.com//proyecto",
  "github.com/equipo/proyecto/",
  "github.com/./proyecto",
  "gitlab.com/equipo/../proyecto",
  "github.com/equipo/proyecto?ref=main",
  "github.com/equipo/proyecto#main",
  "github.com/equipo/proyecto%2Fotro",
  "github.com/equipo/pro yecto",
  "github.com/equipo/proyecto\n",
  String.raw`github.com\equipo\proyecto`,
  `gitlab.com/equipo/${"a".repeat(256 - "gitlab.com/equipo/".length)}`,
])("rejects the repository %j", (repo) => {
  expect(isCanonicalRepo(repo)).toBe(false);
});

it.each([
  "refs/heads/main",
  "refs/heads/Equipo/arreglo_1.2",
  "refs/heads/equipo/-arreglo",
  "refs/heads/lock",
  `refs/heads/${"a".repeat(255 - "refs/heads/".length)}`,
])("accepts the branch %s", (ref) => {
  expect(isBranchRef(ref)).toBe(true);
});

it.each([
  "",
  "main",
  "heads/main",
  "refs/heads/",
  "refs/heads",
  "refs/tags/v1",
  "Refs/heads/main",
  "refs/heads/-main",
  "refs/heads/main.",
  "refs/heads/main.lock",
  "refs/heads/equipo.lock/main",
  "refs/heads/.main",
  "refs/heads/equipo/.main",
  "refs/heads/a..b",
  "refs/heads//main",
  "refs/heads/equipo//main",
  "refs/heads/main/",
  "refs/heads/main~1",
  "refs/heads/main^",
  "refs/heads/main:otra",
  "refs/heads/a@{1}",
  "refs/heads/a*",
  "refs/heads/a b",
  "refs/heads/main\n",
  "refs/heads/$(id)",
  "refs/heads/añadir",
  `refs/heads/${"a".repeat(256 - "refs/heads/".length)}`,
])("rejects the branch %j", (ref) => {
  expect(isBranchRef(ref)).toBe(false);
});
