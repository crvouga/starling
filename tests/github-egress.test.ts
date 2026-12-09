import { describe, expect, it } from "vitest";
import {
  ALLOWED_GRAPHQL_MUTATIONS,
  evaluateGitHubRequest,
  extractGraphqlMutationFields,
  githubAuthorizationHeader,
  isGitHubCredentialHost,
  needsGraphqlBody,
  repoFromResourceId,
} from "../src/domain/github-egress.ts";

const rest = (method: string, path: string, host = "api.github.com", search = "") => evaluateGitHubRequest({ method, host, pathname: path, search });

describe("GitHub credential hosts", () => {
  it("matches exact hostnames only", () => {
    for (const host of ["github.com", "api.github.com", "codeload.github.com", "uploads.github.com"]) expect(isGitHubCredentialHost(host)).toBe(true);
    for (const host of ["gist.github.com", "evil.github.com", "github.com.evil.example", "xgithub.com", "api.github.com.", "objects.githubusercontent.com", "__proto__", "constructor"]) {
      expect(isGitHubCredentialHost(host), host).toBe(false);
    }
  });

  it("builds Basic for github.com and Bearer for the API hosts, and nothing for anyone else", () => {
    expect(githubAuthorizationHeader("github.com", "tok")).toBe(`Basic ${btoa("x-access-token:tok")}`);
    for (const host of ["api.github.com", "codeload.github.com", "uploads.github.com"]) expect(githubAuthorizationHeader(host, "tok")).toBe("Bearer tok");
    expect(githubAuthorizationHeader("registry.npmjs.org", "tok")).toBeNull();
    expect(githubAuthorizationHeader("gist.github.com", "tok")).toBeNull();
  });
});

describe("github.com git smart-HTTP", () => {
  it("credentials only the git protocol endpoints and scopes pushes to one repository", () => {
    expect(rest("GET", "/acme/app.git/info/refs", "github.com", "?service=git-upload-pack")).toEqual({ action: "allow", inject: true });
    expect(rest("POST", "/acme/app.git/git-upload-pack", "github.com")).toEqual({ action: "allow", inject: true });
    expect(rest("GET", "/acme/app.git/info/refs", "github.com", "?service=git-receive-pack")).toEqual({ action: "allow", inject: true, writeRepo: "acme/app" });
    expect(rest("POST", "/Acme/App/git-receive-pack", "github.com")).toEqual({ action: "allow", inject: true, writeRepo: "acme/app" });
  });

  it("never credentials the web UI, release downloads or other paths", () => {
    for (const path of ["/", "/acme/app", "/acme/app/issues/1", "/acme/app/releases/download/v1/x.tgz", "/settings/keys", "/login/oauth/access_token"]) {
      expect(rest("GET", path, "github.com"), path).toEqual({ action: "allow", inject: false });
    }
  });

  it("rejects odd git methods and malformed repository names", () => {
    expect(rest("DELETE", "/acme/app.git/git-receive-pack", "github.com").action).toBe("deny");
    expect(rest("PUT", "/acme/app.git/git-upload-pack", "github.com").action).toBe("deny");
    expect(rest("POST", "/ac me/app.git/git-receive-pack", "github.com").action).toBe("deny");
  });
});

describe("api.github.com REST policy", () => {
  it("allows reads broadly, except credential and key material", () => {
    for (const path of ["/user", "/user/repos", "/repos/acme/app", "/repos/acme/app/pulls", "/search/code", "/rate_limit", "/repos/acme/app/actions/runs"]) {
      expect(rest("GET", path), path).toEqual({ action: "allow", inject: true });
    }
    for (const path of ["/user/keys", "/user/gpg_keys", "/user/ssh_signing_keys", "/authorizations", "/applications/x/token", "/admin/users", "/enterprises/e", "/user/keys/1"]) {
      expect(rest("GET", path).action, path).toBe("deny");
    }
  });

  it("scopes writes to a repository and reports which one", () => {
    expect(rest("POST", "/repos/acme/app/pulls")).toEqual({ action: "allow", inject: true, writeRepo: "acme/app" });
    expect(rest("PATCH", "/repos/Acme/App/issues/3")).toEqual({ action: "allow", inject: true, writeRepo: "acme/app" });
    expect(rest("PUT", "/repos/acme/app/contents/README.md")).toEqual({ action: "allow", inject: true, writeRepo: "acme/app" });
    expect(rest("POST", "/repos/acme/app/git/refs")).toEqual({ action: "allow", inject: true, writeRepo: "acme/app" });
    expect(rest("POST", "/repos/acme/app/actions/runs/1/rerun")).toEqual({ action: "allow", inject: true, writeRepo: "acme/app" });
    expect(rest("POST", "/repos/acme/app/releases")).toEqual({ action: "allow", inject: true, writeRepo: "acme/app" });
  });

  it("lets repositories be created and forked without touching an existing one", () => {
    expect(rest("POST", "/user/repos")).toEqual({ action: "allow", inject: true });
    expect(rest("POST", "/orgs/acme/repos")).toEqual({ action: "allow", inject: true });
    expect(rest("POST", "/repos/upstream/lib/forks")).toEqual({ action: "allow", inject: true });
  });

  it("denies admin-ish and unknown mutations", () => {
    const denied: [string, string][] = [
      ["DELETE", "/repos/acme/app"],
      ["PATCH", "/repos/acme/app"],
      ["PUT", "/repos/acme/app/transfer"],
      ["POST", "/repos/acme/app/transfer"],
      ["POST", "/repos/acme/app/keys"],
      ["POST", "/repos/acme/app/hooks"],
      ["DELETE", "/repos/acme/app/hooks/1"],
      ["PUT", "/repos/acme/app/collaborators/mallory"],
      ["PUT", "/repos/acme/app/rulesets"],
      ["PUT", "/repos/acme/app/environments/prod"],
      ["POST", "/repos/acme/app/pages"],
      ["PUT", "/repos/acme/app/branches/main/protection"],
      ["PUT", "/repos/acme/app/actions/secrets/NAME"],
      ["PUT", "/repos/acme/app/actions/variables/NAME"],
      ["PUT", "/repos/acme/app/actions/permissions"],
      ["POST", "/repos/acme/app/dependabot/secrets/X"],
      ["POST", "/user/keys"],
      ["PATCH", "/user"],
      ["DELETE", "/user/repos"],
      ["PUT", "/user/starred/acme/app"],
      ["POST", "/orgs/acme/members/x"],
      ["PATCH", "/orgs/acme"],
      ["POST", "/gists"],
      ["PUT", "/notifications"],
      ["DELETE", "/repositories/1/hooks/2"],
      ["POST", "/teams/1/members"],
      ["POST", "/repos/acme"],
    ];
    for (const [method, path] of denied) expect(rest(method, path).action, `${method} ${path}`).toBe("deny");
  });

  it("is not fooled by encoding, dot segments, backslashes, doubled slashes or case", () => {
    expect(rest("POST", "/repos/acme/app/%68ooks").action).toBe("deny"); // %68 = h
    expect(rest("POST", "/repos/acme/app%2Fhooks").action).toBe("deny");
    expect(rest("POST", "/repos//acme//app//hooks").action).toBe("deny");
    expect(rest("POST", "/REPOS/acme/app/HOOKS").action).toBe("deny");
    expect(rest("PUT", "/repos/acme/app/branches/main/PROTECTION").action).toBe("deny");
    expect(rest("POST", "/repos/acme/app/issues/../hooks").action).toBe("deny");
    expect(rest("POST", "/repos/acme/app/%2e%2e/hooks").action).toBe("deny");
    expect(rest("POST", "/repos/acme/app/issues%5C..%5Chooks").action).toBe("deny");
    expect(rest("POST", "/repos/acme/app/%E0%A4%A").action).toBe("deny"); // malformed escape
    expect(rest("POST", "/repos/acme/app/issues%00").action).toBe("deny");
    // Encoded and doubled slashes normalize to the same repo, so they cannot dodge the write-scope check.
    expect(rest("POST", "/repos//Acme//App//issues")).toEqual({ action: "allow", inject: true, writeRepo: "acme/app" });
    expect(rest("POST", "/repos/acme/app/issues%2F1")).toEqual({ action: "allow", inject: true, writeRepo: "acme/app" });
  });
});

describe("uploads.github.com and codeload.github.com", () => {
  it("allows release asset uploads to one repo and nothing else on uploads", () => {
    expect(rest("POST", "/repos/acme/app/releases/12/assets", "uploads.github.com")).toEqual({ action: "allow", inject: true, writeRepo: "acme/app" });
    expect(rest("GET", "/repos/acme/app/releases/12/assets", "uploads.github.com").action).toBe("deny");
    expect(rest("POST", "/repos/acme/app/hooks", "uploads.github.com").action).toBe("deny");
  });

  it("serves tarballs read-only", () => {
    expect(rest("GET", "/acme/app/legacy.tar.gz/main", "codeload.github.com")).toEqual({ action: "allow", inject: true });
    expect(rest("POST", "/acme/app/legacy.tar.gz/main", "codeload.github.com").action).toBe("deny");
  });

  it("does not credential other hosts", () => {
    expect(rest("DELETE", "/anything", "registry.npmjs.org")).toEqual({ action: "allow", inject: false });
  });
});

describe("GraphQL mutation scanner", () => {
  it("lists the root fields of every mutation, through aliases, comments, strings and directives", () => {
    expect(extractGraphqlMutationFields("query { viewer { login } }")).toEqual([]);
    expect(extractGraphqlMutationFields("{ viewer { login } }")).toEqual([]);
    expect(extractGraphqlMutationFields("mutation M($i: CreatePullRequestInput!) { createPullRequest(input: $i) { pullRequest { url } } }")).toEqual(["createPullRequest"]);
    expect(extractGraphqlMutationFields("mutation { a: closeIssue(input:{issueId:\"}{\"}) { clientMutationId } b: reopenIssue(input:{}) @include(if: true) { clientMutationId } }")).toEqual(["closeIssue", "reopenIssue"]);
    expect(extractGraphqlMutationFields('# mutation { deleteRepository }\nquery Q { x(a: "mutation { deleteRepository }") }')).toEqual([]);
    expect(extractGraphqlMutationFields('query A { x } mutation B { addComment(input:{body:"""}} { mergePullRequest """}){ id } }')).toEqual(["addComment"]);
  });

  it("returns null (callers deny) for anything it cannot analyze with confidence", () => {
    for (const doc of [
      "mutation { ...M }",
      "mutation { ... on Mutation { deleteIssue } }",
      "fragment M on Mutation { deleteIssue }",
      "mutation {",
      "mutation { addComment(input: { body: \"x }",
      "what is this",
      "mutation { a(b: ¿) { c } }",
      "",
    ]) {
      const result = extractGraphqlMutationFields(doc);
      expect(result === null || (doc === "" && result.length === 0), doc).toBe(true);
    }
  });

  it("hides nothing in a second operation or behind an alias", () => {
    expect(extractGraphqlMutationFields("mutation A { addComment(input:{}){ id } } mutation B { x: deleteRepository(input:{}){ id } }")).toEqual(["addComment", "deleteRepository"]);
  });
});

describe("api.github.com/graphql policy", () => {
  const gql = (query: unknown, method = "POST", wrap = true) =>
    evaluateGitHubRequest({ method, host: "api.github.com", pathname: "/graphql", search: "", graphqlBody: wrap ? JSON.stringify({ query }) : String(query) });

  it("allows queries and allowlisted mutations", () => {
    expect(gql("query { viewer { login } }")).toEqual({ action: "allow", inject: true });
    expect(gql("mutation { createPullRequest(input:{}) { pullRequest { id } } }")).toEqual({ action: "allow", inject: true });
    for (const name of ALLOWED_GRAPHQL_MUTATIONS) expect(gql(`mutation { ${name} }`).action, name).toBe("allow");
  });

  it("denies unknown mutations, including merge and delete, and anything uninspectable", () => {
    expect(gql("mutation { mergePullRequest(input:{}) { id } }").action).toBe("deny");
    expect(gql("mutation { deleteBranchProtectionRule(input:{}) { id } }").action).toBe("deny");
    expect(gql("mutation { addComment(input:{}){id} updateRepository(input:{}){id} }").action).toBe("deny");
    expect(gql("mutation { ...F }").action).toBe("deny");
    expect(gql("not json", "POST", false).action).toBe("deny");
    expect(gql("[]", "POST", false).action).toBe("deny");
    expect(gql('[{"query":"mutation { deleteRepository }"}]', "POST", false).action).toBe("deny");
    expect(gql('{"extensions":{"persistedQuery":{"sha256Hash":"x"}}}', "POST", false).action).toBe("deny");
    expect(gql(42).action).toBe("deny");
    expect(gql("query { x }", "GET").action).toBe("deny");
    expect(evaluateGitHubRequest({ method: "POST", host: "api.github.com", pathname: "/graphql", search: "", graphqlBody: null }).action).toBe("deny");
  });

  it("asks for the body only for POST /graphql on the API host", () => {
    expect(needsGraphqlBody({ method: "POST", host: "api.github.com", pathname: "/graphql" })).toBe(true);
    expect(needsGraphqlBody({ method: "POST", host: "api.github.com", pathname: "/%67raphql" })).toBe(true);
    expect(needsGraphqlBody({ method: "GET", host: "api.github.com", pathname: "/graphql" })).toBe(false);
    expect(needsGraphqlBody({ method: "POST", host: "api.github.com", pathname: "/repos/a/b/issues" })).toBe(false);
    expect(needsGraphqlBody({ method: "POST", host: "evil.example", pathname: "/graphql" })).toBe(false);
  });
});

describe("repository resource ids", () => {
  it("derives owner/repo only from github_repo canonical ids", () => {
    expect(repoFromResourceId("github:repo:Acme/App")).toBe("acme/app");
    expect(repoFromResourceId("github:pr:acme/app#1")).toBeNull();
    expect(repoFromResourceId("preview:x")).toBeNull();
  });
});
