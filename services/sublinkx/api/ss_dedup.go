package api

import (
	"errors"
	"github.com/gin-gonic/gin"
	"net/http"
	"sublink/models"
	"sync"
)

// Serializes identity lookup + mutation across manual writes, imports and
// automatic publication. A unique index cannot be installed over legacy
// duplicates without deleting data, so those duplicates remain inspectable.
var nodeMutationMutex sync.Mutex

func respondSSConflict(c *gin.Context, err error) bool {
	var conflict *models.SSIdentityConflict
	if !errors.As(err, &conflict) {
		return false
	}
	ids := conflict.IDs
	if len(ids) > 20 {
		ids = ids[:20]
	}
	c.JSON(http.StatusConflict, gin.H{"code": "SS_NODE_CONFLICT", "msg": conflict.Error(), "nodeIds": ids, "bound": conflict.Bound, "reason": conflict.Reason})
	return true
}
