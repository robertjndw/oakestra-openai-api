package modelpack

import (
	"fmt"
	"strings"
)

// Reference is a parsed OCI reference.
type Reference struct {
	// Host is the registry host as it is dialled, with Docker Hub resolved
	// to registry-1.docker.io.
	Host string
	// Repository is the path below the host.
	Repository string
	// Ref is the tag or the digest.
	Ref string
}

func (r Reference) String() string {
	sep := ":"
	if strings.Contains(r.Ref, ":") { // a digest; tags have no colon
		sep = "@"
	}
	return r.Host + "/" + r.Repository + sep + r.Ref
}

// ParseReference splits an OCI reference such as
// ghcr.io/org/model:v1 or registry:5000/model@sha256:... into its parts.
// A missing tag means latest. In name:tag@digest the digest wins, and the
// tag is dropped because the registry API takes only one of them.
func ParseReference(s string) (Reference, error) {
	s = strings.TrimSpace(s)
	if s == "" || strings.ContainsAny(s, " \t\r\n") || strings.Contains(s, "://") {
		return Reference{}, fmt.Errorf("%q is not an OCI reference like registry.example.com/models/name:tag", s)
	}
	name, digest, pinned := strings.Cut(s, "@")
	ref := "latest"
	if i := strings.LastIndex(name, ":"); i > strings.LastIndex(name, "/") {
		name, ref = name[:i], name[i+1:]
	}
	if pinned {
		ref = digest
	}

	host, repo := "docker.io", name
	if first, rest, ok := strings.Cut(name, "/"); ok &&
		(strings.ContainsAny(first, ".:") || first == "localhost") {
		host, repo = first, rest
	}
	if host == "docker.io" {
		host = "registry-1.docker.io"
		if !strings.Contains(repo, "/") {
			repo = "library/" + repo
		}
	}
	if repo == "" || ref == "" || strings.Contains(repo, "//") {
		return Reference{}, fmt.Errorf("%q is not an OCI reference like registry.example.com/models/name:tag", s)
	}
	return Reference{Host: host, Repository: repo, Ref: ref}, nil
}

// plainHTTP is true for registries on this machine, which are commonly run
// without TLS (a local registry:2 on port 5000).
func (r Reference) plainHTTP() bool {
	host := r.Host
	if i := strings.LastIndex(host, ":"); i >= 0 {
		host = host[:i]
	}
	return host == "localhost" || host == "127.0.0.1"
}
