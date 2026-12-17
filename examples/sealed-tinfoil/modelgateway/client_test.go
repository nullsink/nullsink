package modelgateway

import (
	"testing"

	"github.com/tinfoilsh/tinfoil-go/verify"
)

func TestVerifiedProject(t *testing.T) {
	for _, tt := range []struct {
		name string
		want bool
	}{
		{"/tinfoil-inference/gpt-oss-120b/r1", true},
		{"/tinfoil-inference/gpt-oss-120b/r2", true},
		{"/tinfoil-inference/gpt-oss-120b-preview/r1", false},
		{"/other/gpt-oss-120b/r1", false},
		{"/tinfoil-inference/gpt-oss-120b", false},
	} {
		err := checkProject(verify.ConfigVerification{Name: tt.name}, true)
		if (err == nil) != tt.want {
			t.Errorf("config %q: accepted = %t, error = %v", tt.name, err == nil, err)
		}
	}
	if err := checkProject(verify.ConfigVerification{}, false); err == nil {
		t.Error("accepted a replica without an endorsed config")
	}
}
