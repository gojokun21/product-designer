<?php
/**
 * How big the garment is. The mockups show size M; a print keeps its cm on every
 * size, so on a 3XL it has to look smaller than on an XS. The editor gets the
 * ratio between the chest width of the chosen size and the one of size M.
 *
 * Chest widths come from the shop's size chart (ACF, Common Settings → Size
 * Chart), so the editor follows it.
 *
 * @package ProductDesigner
 */

namespace ProductDesigner\Core;

if ( ! defined( 'ABSPATH' ) ) {
    exit;
}

final class Garment_Sizes {

    /** The size the mockups are drawn at. */
    private const REFERENCE = 'M';

    /** Garment type => word in its size chart's title. The pullover is cut like the hoodie. */
    private const CHARTS = [ 'tricou' => 'tricou', 'hanorac' => 'hanorac', 'pulover' => 'hanorac' ];

    /** Chest widths in cm, for a shop without a size chart. */
    private const DEFAULTS = [
        'tricou'  => [ 'XS' => 48, 'S' => 50, 'M' => 52, 'L' => 56, 'XL' => 60, 'XXL' => 62, 'XXXL' => 68 ],
        'hanorac' => [ 'XS' => 49, 'S' => 54, 'M' => 56, 'L' => 57, 'XL' => 60, 'XXL' => 64, 'XXXL' => 67 ],
    ];

    /**
     * @return array{size:string,scale:float}|null Null for a garment without sizes (the cap).
     */
    public static function for_variation( string $garment_type, int $variation_id ) : ?array {
        $widths = self::chest_widths( $garment_type );
        if ( ! $widths || ! $variation_id ) {
            return null;
        }
        foreach ( wc_get_product_variation_attributes( $variation_id ) as $attribute => $value ) {
            $taxonomy = str_replace( 'attribute_', '', (string) $attribute );
            $term     = taxonomy_exists( $taxonomy ) ? get_term_by( 'slug', $value, $taxonomy ) : null;
            $label    = $term instanceof \WP_Term ? $term->name : (string) $value;
            $size     = self::normalize( $label );
            if ( isset( $widths[ $size ] ) ) {
                return [ 'size' => $label, 'scale' => round( $widths[ $size ] / $widths[ self::REFERENCE ], 4 ) ];
            }
        }
        return null;
    }

    /** @return array<string,float> Normalized size => chest width in cm. */
    private static function chest_widths( string $garment_type ) : array {
        static $cache = [];
        $chart = self::CHARTS[ $garment_type ] ?? '';
        if ( $chart === '' ) {
            return [];
        }
        if ( ! isset( $cache[ $chart ] ) ) {
            $widths          = self::from_shop_chart( $chart );
            $cache[ $chart ] = isset( $widths[ self::REFERENCE ] ) ? $widths : self::DEFAULTS[ $chart ];
        }
        return $cache[ $chart ];
    }

    /** Read raw, so the numbers are the same in every language. */
    private static function from_shop_chart( string $title ) : array {
        $base   = 'options_size_chart_charts';
        $widths = [];
        for ( $i = 0, $charts = (int) get_option( $base ); $i < $charts; $i++ ) {
            if ( stripos( (string) get_option( "{$base}_{$i}_title" ), $title ) === false ) {
                continue;
            }
            for ( $j = 0, $rows = (int) get_option( "{$base}_{$i}_rows" ); $j < $rows; $j++ ) {
                $width = (float) str_replace( ',', '.', (string) get_option( "{$base}_{$i}_rows_{$j}_a" ) );
                if ( $width > 0 ) {
                    $widths[ self::normalize( (string) get_option( "{$base}_{$i}_rows_{$j}_size" ) ) ] = $width;
                }
            }
            break;
        }
        return $widths;
    }

    /** „2XL" and „XXL" are the same size. */
    private static function normalize( string $label ) : string {
        $size = strtoupper( trim( $label ) );
        return (string) preg_replace_callback( '/^(\d)X/', static fn( $m ) => str_repeat( 'X', (int) $m[1] ), $size );
    }
}
