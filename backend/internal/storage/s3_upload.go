package storage

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/aws/aws-sdk-go/aws"
	"github.com/aws/aws-sdk-go/aws/awserr"
	awss3 "github.com/aws/aws-sdk-go/service/s3"
)

var ErrS3UploadMissing = errors.New("S3 upload object is not present")

type S3UploadObject struct {
	Size   int64
	ETag   string
	Prefix []byte
}

// The URL is signed for the configured endpoint and one temporary object. It
// must never be rewritten to a CDN hostname after signing.
func SignedS3UploadURL(setting Settings, key, mimeType string, size int64, expires time.Time) (string, map[string]string, error) {
	if setting.Provider != s3Provider || size <= 0 || !expires.After(time.Now()) {
		return "", nil, errors.New("S3 upload parameters are invalid")
	}
	client, err := NewS3Client(setting, transferTimeout(setting))
	if err != nil {
		return "", nil, err
	}
	req, _ := client.PutObjectRequest(&awss3.PutObjectInput{Bucket: aws.String(setting.Bucket), Key: aws.String(key), ContentType: aws.String(mimeType), ContentLength: aws.Int64(size)})
	value, signedHeaders, err := req.PresignRequest(time.Until(expires))
	if err != nil {
		return "", nil, err
	}
	headers := map[string]string{"Content-Type": mimeType}
	for name, values := range signedHeaders {
		// Browsers set Host and Content-Length themselves for a Blob body.
		if strings.EqualFold(name, "Host") || strings.EqualFold(name, "Content-Length") {
			continue
		}
		headers[name] = strings.Join(values, ",")
	}
	return value, headers, nil
}

func InspectS3Upload(ctx context.Context, setting Settings, key string, prefixBytes int64) (*S3UploadObject, error) {
	if prefixBytes <= 0 {
		return nil, errors.New("S3 upload inspection requires a positive prefix size")
	}
	client, err := NewS3Client(setting, transferTimeout(setting))
	if err != nil {
		return nil, err
	}
	head, err := client.HeadObjectWithContext(ctx, &awss3.HeadObjectInput{Bucket: aws.String(setting.Bucket), Key: aws.String(key)})
	if failure, ok := err.(awserr.RequestFailure); ok && failure.StatusCode() == http.StatusNotFound {
		return nil, ErrS3UploadMissing
	}
	if err != nil {
		return nil, err
	}
	etag := aws.StringValue(head.ETag)
	if etag == "" || aws.Int64Value(head.ContentLength) <= 0 {
		return nil, errors.New("S3 upload object metadata is incomplete")
	}
	body, err := client.GetObjectWithContext(ctx, &awss3.GetObjectInput{Bucket: aws.String(setting.Bucket), Key: aws.String(key), Range: aws.String(fmt.Sprintf("bytes=0-%d", prefixBytes-1)), IfMatch: aws.String(etag)})
	if err != nil {
		return nil, err
	}
	defer body.Body.Close()
	prefix, err := io.ReadAll(io.LimitReader(body.Body, prefixBytes))
	if err != nil {
		return nil, err
	}
	return &S3UploadObject{Size: aws.Int64Value(head.ContentLength), ETag: etag, Prefix: prefix}, nil
}

// CopySourceIfMatch prevents a still-valid PUT URL from replacing the bytes
// between inspection and publication. Only the final object is referenced.
func CommitS3Upload(ctx context.Context, setting Settings, sourceKey, targetKey, etag, mimeType string) (string, error) {
	client, err := NewS3Client(setting, transferTimeout(setting))
	if err != nil {
		return "", err
	}
	copySource := url.PathEscape(setting.Bucket + "/" + sourceKey)
	output, err := client.CopyObjectWithContext(ctx, &awss3.CopyObjectInput{Bucket: aws.String(setting.Bucket), Key: aws.String(targetKey), CopySource: aws.String(copySource), CopySourceIfMatch: aws.String(etag), ContentType: aws.String(mimeType), MetadataDirective: aws.String("REPLACE")})
	if err != nil {
		return "", err
	}
	if output.CopyObjectResult == nil || aws.StringValue(output.CopyObjectResult.ETag) == "" {
		return "", fmt.Errorf("S3 copy did not return an object checksum")
	}
	return strings.Trim(aws.StringValue(output.CopyObjectResult.ETag), `"`), nil
}
